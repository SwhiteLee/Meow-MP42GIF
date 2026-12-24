# Meow MP42GIF · Electron

本地 Windows 批量转 GIF 桌面应用。黑猫使用纯黑 SVG 剪影；动画跟随任务状态，只跟随引擎报告的实时任务。转换仍由 Python + FFmpeg 执行（按列表逐条），不等待动画，也不读取同级 WebView2 版。

- 开发：安装 Node.js、Python、FFmpeg，运行 `npm ci` 和 `npm start`。可用 `MP42GIF_PYTHON` 指定开发 Python。
- 回归：`npm test` 验证工作进程、只读媒体流、手动抽帧、GIF 输出和体积。
- 打包：构建机安装 PyInstaller，准备 FFmpeg、FFprobe 和对应许可证、来源说明。默认读取 `C:\ffmpeg`，可用 `build-electron.ps1` 参数 `-Ffmpeg`、`-Ffprobe`、`-FFmpegNoticeDirectory` 覆盖。`npm run dist` 在 `release/meow-2.3.7` 输出 x64 安装包、便携 ZIP 和解包目录；支持 `-Unpacked` 或校验后的离线 `-ElectronZip`。
- 如需重导旧版转码核心，运行 `python tools/sync-engine.py`；不会覆盖 Meow 界面或图标，不是构建步骤。
- 图标源头见 `desktop_web/index.html` 的 `i-cat`，多尺寸 ICO 可用 `python tools/make-icon.py icon.ico` 从同一造型重建（需 Pillow）。

坐姿猫的 SVG 动作数据位于 `desktop_web/cat-rig.js`：按关键帧插值贝塞尔控制点，使尾巴和耳朵变形；不依赖 Lottie 播放器。

猫的轮廓、眼睛和左尾按参考图重新描成贝塞尔曲线。备有 `tools/make_cat_art.py` 用于重建静态 SVG 与明暗主题对照图，不是构建依赖。

前臂和爪是一条连续的封闭路径。爪尖提示线沿同一条 Bézier 曲线求取，只强调碰球的一侧。

入场、离场各自按任务生命周期独立运行；完成球从成品轨道最左侧入列。任务结束过快也不会快进正在播放的入场。

待处理球从左侧排成规则的叠压横列（最多显 5 颗）。猫的肩部以下由输出栏裁切，前爪自然挂过上沿。转换参数在输出栏下排成一行，批量按钮留在舞台右侧。

成品轨道按可用宽度显示，任务列表单独滚动。可用 python tools/make_meow_icon.py icon.ico 从同一只猫重建 Windows 图标和标题栏 SVG。
