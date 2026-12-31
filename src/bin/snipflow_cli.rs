fn main() {
    snipflow::init_logging();
    let args: Vec<String> = std::env::args().collect();
    log::info!(
        target: "app",
        "SnipFlow CLI v{} started ({})",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS
    );
    let code = snipflow::cli::run_headless_cli(&args[1..]);
    if code != 0 {
        std::process::exit(code);
    }
}
