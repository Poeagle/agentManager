# 苹果风格的样式与组件

从内容向外设计。先摆放一组真实标题、正文、数据和动作，在窄屏决定阅读顺序，再看宽屏哪些信息适合并排。把层次交给字重、间距和表面明暗，优先去掉重复的卡片边框、渐变与阴影。

## 网页起点

[apple.css](../assets/apple.css) 只在 `.apple-ui` 内生效。[activity.html](../assets/activity.html) 演示日期切换、图表与明细。两个文件放在同一目录，单文件交付时用完整 style 元素替换外链。已有项目按角色映射到现有变量和组件。下表是本 Skill 的 Web 建议，不能当作 Apple 官方参数。

| 角色 | 起点 | 取舍 |
|---|---|---|
| 字体 | 系统 UI 字体与中文回退。大标题 34、分组标题 22、正文 17、控件 15、注释 13，按根字号 16 换算为 rem | 正文常规字重，标题半粗，数值启用等宽数字。密集工具可沿用项目字号。长中文先换行，避免缩字 |
| 节奏 | 4、8、12、16、24、32 CSS px | 数值与单位靠近，组间大于组内。对齐文字基线、列表起点、图面边界。窄屏优先把次要动作换行 |
| 表面 | 页面 `--ui-bg`，内容 `--ui-surface`，辅助填充 `--ui-fill` | 一组内容共用一块实底。内部靠间距或细分隔线组织。外圆角 22，控件 10，嵌套圆角随内缩减小，胶囊留给独立动作 |
| 色彩 | 正文 `--ui-text`，说明 `--ui-muted`，动作 `--ui-accent`，错误 `--ui-danger` | 先用中性色构成层次，再点亮主操作或核心数据。深色重建底色层次。警告、选中和焦点另有文字、形状或轮廓 |
| 材质 | `.ui-glass` 只给悬在内容上方的工具条或导航使用 | Web 模糊是视觉近似。不要给图面、数据行、节点或整页叠玻璃。背景变化影响读字时用实底 |
| 动效 | 状态切换约 150 ms，优先颜色与透明度 | 仅强调因果或位置变化。频繁操作不等待动画，减少动态效果时保留即时状态反馈 |

外层默认跟随系统。预览可在同一元素设置 `data-theme="light"` 或 `"dark"`，恢复自动时移除该属性。样式用 `light-dark()` 绑定成对颜色，旧浏览器保留浅色实底。不要安装或打包系统专属字体。

## 按场景组合

- **导航与动作**　桌面侧栏展示当前位置，窄屏可收起并保留返回路径。工具条放当前页面动作，低频动作可收入“更多”。主按钮点明结果，次要动作用文字。图标按钮有可访问名称、焦点和按下反馈。
- **分段与列表**　少量同层互斥选项用原生单选组，轨道轻，选项以实底和字重表示选中。多项或长文案改用选择器。设置列表左侧标题、右侧值或开关，点击区围住整项。触屏示例预留约 44 CSS px 高度，密集桌面保持可辨间隔。
- **表单与弹层**　保留持久标签，输入错误紧邻字段。单步确认用系统对话框，复杂编辑保留独立页面。关闭时回到触发控件。说明用户如何恢复，保留已经填过的值。
- **图表与报表**　优先把结论、单位和时间范围放在图旁。精确值可展开查看。用 `--ui-series` 和 `--ui-compare` 配合标记或线型，参考线退后。SVG 内用变量或 currentColor，独立导出解析成具体色值并带上背景。流程图沿用同一组文字、表面和线条角色，具体规则由 `visualization-design` 的 `references/diagram.md` 提供。

## 平台与来源

原生应用优先系统组件、动态字体和语义色。SwiftUI 的分段选择可用 Picker，网页用有名称的 radio 组，React Native 和 Flutter 采用项目中支持可访问状态与文字缩放的等价控件。Electron、Tauri 等还要核对桌面键盘与窗口尺寸。按目标平台和版本查证具体 API。网页保留自身导航与键盘约定。

按问题查原文。字体看 [Typography](https://developer.apple.com/design/human-interface-guidelines/typography)，外观看 [Color](https://developer.apple.com/design/human-interface-guidelines/color) 与 [Dark Mode](https://developer.apple.com/design/human-interface-guidelines/dark-mode)，悬浮层看 [Materials · Liquid Glass](https://developer.apple.com/design/human-interface-guidelines/materials#Liquid-Glass)，图表看 [Charting data](https://developer.apple.com/design/human-interface-guidelines/charting-data) 和 [Charts](https://developer.apple.com/design/human-interface-guidelines/charts)，交互看 [Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility) 与 [Buttons](https://developer.apple.com/design/human-interface-guidelines/buttons)。无法访问时说明依据范围，不伪造引文。

工作模式、按需查阅和样式角色参考 [dickwu/apple-design-skill](https://github.com/dickwu/apple-design-skill/tree/eb3fb3a0dccdd957c53a48a28c258cd9163d942b)。本地示例独立实现，未收录 Apple 指南全文。
