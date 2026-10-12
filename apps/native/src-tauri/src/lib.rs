//! 桌面与移动容器共用入口。
//! 安全边界（计划书 9.3）：核心能力通过官方插件 + capabilities 白名单提供；
//! 后续新增自定义命令时必须在命令内自行校验路径与资源归属。

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .run(tauri::generate_context!())
        .expect("Tauri 应用启动失败");
}
