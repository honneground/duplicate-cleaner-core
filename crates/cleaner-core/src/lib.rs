pub mod analyzer;
pub mod cache;
pub mod cleaner;
pub mod config;
pub mod family;
pub mod installer;
pub mod runtime;
pub mod scanner;
pub mod updater;

pub use analyzer::{
    accepts_extension_filter, AnalyzedFile, CompareOptions, DefaultExactFileAnalyzer, FileAnalyzer,
    FileMetrics, ScanMode,
};
pub use config::{AndroidStorageMode, AppBrandConfig};
pub use installer::maybe_handle_uninstall_flag;
pub use runtime::run_app;
