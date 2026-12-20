// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some(papr_lib::podcast_asr::ASR_DECODE_WORKER_FLAG) {
        let Some(input) = args.get(2) else {
            eprintln!("missing input path for --asr-decode");
            std::process::exit(2);
        };
        let Some(output) = args.get(3) else {
            eprintln!("missing output path for --asr-decode");
            std::process::exit(2);
        };
        if let Err(err) = papr_lib::podcast_asr::run_decode_worker(
            std::path::Path::new(input),
            std::path::Path::new(output),
        ) {
            eprintln!("{err}");
            std::process::exit(1);
        }
        return;
    }
    papr_lib::run()
}
