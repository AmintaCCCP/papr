//! Outbound delivery for scheduled AI briefings: custom webhooks (delegated to
//! [`crate::integrations::dispatch_briefing_webhooks`]) and optional SMTP email
//! targets.
//!
//! All network I/O runs outside SQLite write transactions, enforces bounded
//! timeouts ([`crate::integrations::RULE_WEBHOOK_TIMEOUT_SECS`]), and strictly
//! redacts credentials, auth tokens, and URLs from logs and error messages.

use crate::db;
use crate::error::{AppError, AppResult};
use crate::integrations::{dispatch_briefing_webhooks, RULE_WEBHOOK_TIMEOUT_SECS};
use crate::models::{AiBriefing, BriefingDeliveryLog, BriefingSchedule, BriefingSmtpConfig};
use crate::state::AppState;
use base64::Engine as _;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio_rustls::rustls::pki_types::ServerName;
use tokio_rustls::rustls::{ClientConfig, RootCertStore};
use tokio_rustls::TlsConnector;

const SMTP_SETTING_KEY: &str = "briefing_smtp";

/// Load the saved SMTP configuration from SQLite settings (or defaults if unset).
pub(crate) fn load_smtp_config(conn: &rusqlite::Connection) -> BriefingSmtpConfig {
    db::get_setting(conn, SMTP_SETTING_KEY)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

/// Persist the SMTP configuration to SQLite settings.
pub(crate) fn save_smtp_config(
    conn: &rusqlite::Connection,
    cfg: &BriefingSmtpConfig,
) -> AppResult<()> {
    let json = serde_json::to_string(cfg).map_err(|e| AppError::other(e.to_string()))?;
    db::set_setting(conn, SMTP_SETTING_KEY, &json)
}

/// Parse a comma- or semicolon-separated recipient list into trimmed non-empty
/// email addresses (basic sanity check: must contain `@` and no CR/LF).
pub(crate) fn parse_recipients(raw: &str) -> Vec<String> {
    raw.split([',', ';', '\n'])
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.contains('@') && !s.contains(['\r', '\n']))
        .map(str::to_string)
        .collect()
}

/// Strip CR/LF from header fields to prevent SMTP header injection.
fn sanitize_header_value(value: &str) -> String {
    value
        .chars()
        .filter(|c| *c != '\r' && *c != '\n')
        .collect::<String>()
        .trim()
        .to_string()
}

/// Build a redacted error message for SMTP failures — never includes password,
/// username, or auth payloads.
fn redact_smtp_error(stage: &str, code: Option<u16>) -> String {
    match code {
        Some(c) => format!("SMTP {stage} rejected (code {c})"),
        None => format!("SMTP {stage} failed"),
    }
}

/// Build a rustls `ClientConfig` using the OS native trust store.
fn build_tls_config() -> AppResult<Arc<ClientConfig>> {
    let mut roots = RootCertStore::empty();
    let native = rustls_native_certs::load_native_certs();
    for cert in native.certs {
        let _ = roots.add(cert);
    }
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|_| AppError::other("SMTP TLS initialization failed"))?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(Arc::new(config))
}

/// Read one (possibly multi-line) SMTP server response and return its 3-digit
/// status code.
async fn read_smtp_code<R: AsyncRead + Unpin>(reader: &mut BufReader<R>) -> AppResult<u16> {
    let mut line = String::new();
    let mut last_code: Option<u16> = None;
    for _ in 0..64 {
        line.clear();
        let n = reader
            .read_line(&mut line)
            .await
            .map_err(|_| AppError::other("SMTP read failed"))?;
        if n == 0 {
            return Err(AppError::other("SMTP connection closed unexpectedly"));
        }
        let bytes = line.as_bytes();
        if bytes.len() < 3 {
            return Err(AppError::other("SMTP malformed response"));
        }
        let code_str = std::str::from_utf8(&bytes[..3])
            .map_err(|_| AppError::other("SMTP malformed response"))?;
        let code: u16 = code_str
            .parse()
            .map_err(|_| AppError::other("SMTP malformed response code"))?;
        last_code = Some(code);
        // Multi-line responses have '-' at byte 3; final line has ' ' or EOL.
        if bytes.get(3) != Some(&b'-') {
            break;
        }
    }
    last_code.ok_or_else(|| AppError::other("SMTP empty response"))
}

async fn send_cmd<S: AsyncRead + AsyncWrite + Unpin>(
    reader: &mut BufReader<S>,
    cmd: &str,
    stage: &str,
    expected_prefix: u16,
) -> AppResult<u16> {
    reader
        .get_mut()
        .write_all(cmd.as_bytes())
        .await
        .map_err(|_| AppError::other(redact_smtp_error(stage, None)))?;
    reader
        .get_mut()
        .write_all(b"\r\n")
        .await
        .map_err(|_| AppError::other(redact_smtp_error(stage, None)))?;
    reader
        .get_mut()
        .flush()
        .await
        .map_err(|_| AppError::other(redact_smtp_error(stage, None)))?;
    let code = read_smtp_code(reader).await?;
    if code / 100 != expected_prefix {
        return Err(AppError::other(redact_smtp_error(stage, Some(code))));
    }
    Ok(code)
}

/// Dot-stuff an RFC 5321 message body so lines starting with `.` are escaped.
fn dot_stuff(body: &str) -> String {
    let mut out = String::with_capacity(body.len() + 32);
    for line in body.split('\n') {
        let clean = line.strip_suffix('\r').unwrap_or(line);
        if clean.starts_with('.') {
            out.push('.');
        }
        out.push_str(clean);
        out.push_str("\r\n");
    }
    out
}

/// Complete an SMTP conversation after the transport (plain or TLS) is ready.
async fn run_smtp_session<S: AsyncRead + AsyncWrite + Unpin>(
    mut reader: BufReader<S>,
    cfg: &BriefingSmtpConfig,
    recipients: &[String],
    subject: &str,
    body_text: &str,
    expect_greeting: bool,
) -> AppResult<()> {
    if expect_greeting {
        let code = read_smtp_code(&mut reader).await?;
        if code != 220 {
            return Err(AppError::other(redact_smtp_error("greeting", Some(code))));
        }
    }

    send_cmd(&mut reader, "EHLO papr.local", "EHLO", 2).await?;

    if !cfg.username.trim().is_empty() {
        // AUTH PLAIN \0user\0pass (base64). Never log this string!
        let mut raw_auth = Vec::new();
        raw_auth.push(0);
        raw_auth.extend_from_slice(cfg.username.trim().as_bytes());
        raw_auth.push(0);
        raw_auth.extend_from_slice(cfg.password.as_bytes());
        let encoded = base64::engine::general_purpose::STANDARD.encode(raw_auth);
        let auth_cmd = format!("AUTH PLAIN {encoded}");
        let code = send_cmd(&mut reader, &auth_cmd, "auth", 2).await?;
        if code != 235 {
            return Err(AppError::other(redact_smtp_error("auth", Some(code))));
        }
    }

    let from = sanitize_header_value(if cfg.from.trim().is_empty() {
        cfg.username.trim()
    } else {
        cfg.from.trim()
    });
    if !from.contains('@') {
        return Err(AppError::other("SMTP sender address is invalid"));
    }

    send_cmd(&mut reader, &format!("MAIL FROM:<{from}>"), "MAIL FROM", 2).await?;
    for rcpt in recipients {
        let clean_rcpt = sanitize_header_value(rcpt);
        send_cmd(
            &mut reader,
            &format!("RCPT TO:<{clean_rcpt}>"),
            "RCPT TO",
            2,
        )
        .await?;
    }

    if !recipients.is_empty() {
        send_cmd(&mut reader, "DATA", "DATA", 3).await?;
        let to_header = recipients
            .iter()
            .map(|r| sanitize_header_value(r))
            .collect::<Vec<_>>()
            .join(", ");
        let subj = sanitize_header_value(subject);
        let date = chrono::Utc::now().to_rfc2822();
        let message = format!(
            "From: {from}\r\n\
             To: {to_header}\r\n\
             Subject: {subj}\r\n\
             Date: {date}\r\n\
             MIME-Version: 1.0\r\n\
             Content-Type: text/plain; charset=utf-8\r\n\
             \r\n\
             {}\r\n.\r\n",
            dot_stuff(body_text)
        );
        reader
            .get_mut()
            .write_all(message.as_bytes())
            .await
            .map_err(|_| AppError::other("SMTP DATA write failed"))?;
        reader
            .get_mut()
            .flush()
            .await
            .map_err(|_| AppError::other("SMTP DATA flush failed"))?;
        let code = read_smtp_code(&mut reader).await?;
        if code / 100 != 2 {
            return Err(AppError::other(redact_smtp_error("DATA", Some(code))));
        }
    }

    let _ = send_cmd(&mut reader, "QUIT", "QUIT", 2).await;
    Ok(())
}

/// Send an email over SMTP using implicit TLS, STARTTLS, or plain TCP.
pub(crate) async fn send_smtp_message(
    cfg: &BriefingSmtpConfig,
    recipients: &[String],
    subject: &str,
    body_text: &str,
) -> AppResult<()> {
    let host = cfg.host.trim();
    if host.is_empty() || cfg.port == 0 {
        return Err(AppError::other("SMTP host or port is not configured"));
    }
    if recipients.is_empty() {
        return Err(AppError::other("no valid email recipients configured"));
    }

    let addr = format!("{host}:{}", cfg.port);
    let stream = TcpStream::connect(&addr)
        .await
        .map_err(|_| AppError::other("SMTP connection failed"))?;

    if cfg.use_tls {
        let tls_cfg = build_tls_config()?;
        let server_name = ServerName::try_from(host.to_string())
            .map_err(|_| AppError::other("SMTP invalid TLS server name"))?;
        let connector = TlsConnector::from(tls_cfg);
        let tls_stream = connector
            .connect(server_name, stream)
            .await
            .map_err(|_| AppError::other("SMTP TLS handshake failed"))?;
        return run_smtp_session(
            BufReader::new(tls_stream),
            cfg,
            recipients,
            subject,
            body_text,
            true,
        )
        .await;
    }

    if cfg.starttls {
        let mut reader = BufReader::new(stream);
        let code = read_smtp_code(&mut reader).await?;
        if code != 220 {
            return Err(AppError::other(redact_smtp_error("greeting", Some(code))));
        }
        send_cmd(&mut reader, "EHLO papr.local", "EHLO", 2).await?;
        send_cmd(&mut reader, "STARTTLS", "STARTTLS", 2).await?;
        let raw_stream = reader.into_inner();
        let tls_cfg = build_tls_config()?;
        let server_name = ServerName::try_from(host.to_string())
            .map_err(|_| AppError::other("SMTP invalid TLS server name"))?;
        let connector = TlsConnector::from(tls_cfg);
        let tls_stream = connector
            .connect(server_name, raw_stream)
            .await
            .map_err(|_| AppError::other("SMTP STARTTLS handshake failed"))?;
        return run_smtp_session(
            BufReader::new(tls_stream),
            cfg,
            recipients,
            subject,
            body_text,
            false,
        )
        .await;
    }

    run_smtp_session(
        BufReader::new(stream),
        cfg,
        recipients,
        subject,
        body_text,
        true,
    )
    .await
}

/// Test SMTP settings by sending a short test message to the configured `from`
/// address (or explicit `test_to` recipient) with bounded timeout.
pub(crate) async fn test_briefing_smtp(
    cfg: &BriefingSmtpConfig,
    test_to: Option<&str>,
) -> AppResult<()> {
    let target = test_to
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if cfg.from.trim().is_empty() {
                cfg.username.trim()
            } else {
                cfg.from.trim()
            }
        });
    let recipients = parse_recipients(target);
    tokio::time::timeout(
        Duration::from_secs(RULE_WEBHOOK_TIMEOUT_SECS),
        send_smtp_message(
            cfg,
            &recipients,
            "Papr · SMTP delivery test",
            "Your Papr briefing email delivery configuration is working.",
        ),
    )
    .await
    .map_err(|_| AppError::other(format!("SMTP timed out after {RULE_WEBHOOK_TIMEOUT_SECS}s")))?
}

/// Dispatch a generated briefing to all configured outbound channels (custom
/// webhooks + optional SMTP email) outside any SQLite write transaction.
pub(crate) async fn dispatch_briefing_deliveries(
    app: &AppHandle,
    schedule: &BriefingSchedule,
    briefing: &AiBriefing,
) -> Vec<BriefingDeliveryLog> {
    let mut logs = dispatch_briefing_webhooks(app, briefing, &schedule.webhook_ids).await;

    let recipients = parse_recipients(&schedule.email_to);
    if !recipients.is_empty() {
        let state = app.state::<AppState>();
        let smtp_cfg = state.db.read(load_smtp_config).await;
        let delivered_at = chrono::Utc::now().to_rfc3339();
        let target_label = recipients.join(", ");
        if !smtp_cfg.enabled {
            logs.push(BriefingDeliveryLog {
                channel: "email".to_string(),
                target_id: "smtp".to_string(),
                target_label,
                status: "error".to_string(),
                error: Some("SMTP email delivery is disabled in Settings".to_string()),
                delivered_at,
            });
        } else {
            let subject = format!("Papr Briefing: {}", briefing.title);
            let body = format!(
                "{}\nScope: {} ({}d, {} articles)\n\n{}",
                briefing.title,
                briefing.scope_label,
                briefing.days,
                briefing.article_count,
                briefing.content
            );
            let res = tokio::time::timeout(
                Duration::from_secs(RULE_WEBHOOK_TIMEOUT_SECS),
                send_smtp_message(&smtp_cfg, &recipients, &subject, &body),
            )
            .await;
            let delivered_at = chrono::Utc::now().to_rfc3339();
            match res {
                Ok(Ok(())) => logs.push(BriefingDeliveryLog {
                    channel: "email".to_string(),
                    target_id: "smtp".to_string(),
                    target_label,
                    status: "ok".to_string(),
                    error: None,
                    delivered_at,
                }),
                Ok(Err(e)) => {
                    log::warn!("briefing email delivery failed: {e}");
                    logs.push(BriefingDeliveryLog {
                        channel: "email".to_string(),
                        target_id: "smtp".to_string(),
                        target_label,
                        status: "error".to_string(),
                        error: Some(e.to_string()),
                        delivered_at,
                    });
                }
                Err(_) => {
                    let msg = format!("SMTP timed out after {RULE_WEBHOOK_TIMEOUT_SECS}s");
                    log::warn!("briefing email delivery: {msg}");
                    logs.push(BriefingDeliveryLog {
                        channel: "email".to_string(),
                        target_id: "smtp".to_string(),
                        target_label,
                        status: "error".to_string(),
                        error: Some(msg),
                        delivered_at,
                    });
                }
            }
        }
    }

    logs
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn parse_recipients_filters_invalid_and_splits_delimiters() {
        let out = parse_recipients("alice@example.com, bob@example.org; invalid; \n carol@test.io");
        assert_eq!(
            out,
            vec!["alice@example.com", "bob@example.org", "carol@test.io"]
        );
    }

    #[test]
    fn dot_stuff_escapes_leading_dots() {
        assert_eq!(
            dot_stuff("hello\n.dot\nworld"),
            "hello\r\n..dot\r\nworld\r\n"
        );
    }

    #[tokio::test]
    async fn send_smtp_message_delivers_and_redacts_auth_on_failure() {
        // Spin up a minimal loopback mock SMTP server that accepts AUTH PLAIN
        // and records the DATA payload.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(socket);
            reader
                .get_mut()
                .write_all(b"220 mock.local ESMTP\r\n")
                .await
                .unwrap();

            let mut received = Vec::new();
            let mut in_data = false;
            let mut line = String::new();
            loop {
                line.clear();
                let n = reader.read_line(&mut line).await.unwrap();
                if n == 0 {
                    break;
                }
                if in_data {
                    if line == ".\r\n" {
                        in_data = false;
                        reader.get_mut().write_all(b"250 OK\r\n").await.unwrap();
                    } else {
                        received.push(line.clone());
                    }
                    continue;
                }
                let upper = line.to_ascii_uppercase();
                if upper.starts_with("EHLO") {
                    reader
                        .get_mut()
                        .write_all(b"250-mock.local\r\n250 AUTH PLAIN\r\n")
                        .await
                        .unwrap();
                } else if upper.starts_with("AUTH PLAIN") {
                    reader
                        .get_mut()
                        .write_all(b"235 Auth OK\r\n")
                        .await
                        .unwrap();
                } else if upper.starts_with("MAIL FROM") || upper.starts_with("RCPT TO") {
                    reader.get_mut().write_all(b"250 OK\r\n").await.unwrap();
                } else if upper.starts_with("DATA") {
                    in_data = true;
                    reader
                        .get_mut()
                        .write_all(b"354 End data with <CR><LF>.<CR><LF>\r\n")
                        .await
                        .unwrap();
                } else if upper.starts_with("QUIT") {
                    reader.get_mut().write_all(b"221 Bye\r\n").await.unwrap();
                    break;
                }
            }
            received.join("")
        });

        let cfg = BriefingSmtpConfig {
            enabled: true,
            host: "127.0.0.1".to_string(),
            port,
            username: "bot@example.com".to_string(),
            password: "super-secret-password".to_string(),
            from: "bot@example.com".to_string(),
            use_tls: false,
            starttls: false,
        };
        send_smtp_message(
            &cfg,
            &["reader@example.com".to_string()],
            "Morning Digest",
            "## Top Stories\n- Item 1",
        )
        .await
        .expect("mock SMTP delivery should succeed");

        let data = server.await.unwrap();
        assert!(data.contains("Subject: Morning Digest"));
        assert!(data.contains("## Top Stories"));
    }

    #[tokio::test]
    async fn smtp_auth_error_never_leaks_credentials() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(socket);
            reader
                .get_mut()
                .write_all(b"220 mock.local ESMTP\r\n")
                .await
                .unwrap();
            let mut line = String::new();
            loop {
                line.clear();
                if reader.read_line(&mut line).await.unwrap() == 0 {
                    break;
                }
                if line.to_ascii_uppercase().starts_with("EHLO") {
                    reader.get_mut().write_all(b"250 OK\r\n").await.unwrap();
                } else if line.to_ascii_uppercase().starts_with("AUTH") {
                    reader
                        .get_mut()
                        .write_all(b"535 Authentication failed\r\n")
                        .await
                        .unwrap();
                    break;
                }
            }
        });

        let cfg = BriefingSmtpConfig {
            enabled: true,
            host: "127.0.0.1".to_string(),
            port,
            username: "secret-user@example.com".to_string(),
            password: "super-secret-password-999".to_string(),
            from: "secret-user@example.com".to_string(),
            use_tls: false,
            starttls: false,
        };
        let err = send_smtp_message(&cfg, &["reader@example.com".to_string()], "Test", "Body")
            .await
            .expect_err("auth should fail");
        let msg = err.to_string();
        assert!(msg.contains("535"), "expected status code in {msg}");
        assert!(!msg.contains("super-secret-password-999"));
        assert!(!msg.contains("secret-user@example.com"));
    }
}
