//! Tauri commands for listing, saving, and testing native IM briefing channels.

use crate::briefing_channels::{
    load_im_channels, save_im_channels, test_im_channel, BriefingImChannel, ImChannelTestResult,
};
use crate::error::AppResult;
use crate::state::AppState;
use tauri::State;

/// List all saved native IM push channels for scheduled briefings.
#[tauri::command]
pub async fn briefing_list_im_channels(
    state: State<'_, AppState>,
) -> AppResult<Vec<BriefingImChannel>> {
    Ok(state.db.read(load_im_channels).await)
}

/// Replace the saved native IM push channels list in SQLite settings.
#[tauri::command]
pub async fn briefing_save_im_channels(
    state: State<'_, AppState>,
    channels: Vec<BriefingImChannel>,
) -> AppResult<Vec<BriefingImChannel>> {
    state
        .db
        .write(move |conn| save_im_channels(conn, &channels))
        .await
}

/// Send a short test briefing notification to a single channel configuration
/// (including unsaved draft configurations) using the shared HTTP client.
#[tauri::command]
pub async fn briefing_test_im_channel(
    state: State<'_, AppState>,
    channel: BriefingImChannel,
) -> AppResult<ImChannelTestResult> {
    let client = state.http();
    Ok(test_im_channel(&client, &channel).await)
}
