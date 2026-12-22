// 光圈儿工具箱二进制入口（仅 Windows 发布版隐藏控制台）
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    photon_toolbox_lib::run()
}
