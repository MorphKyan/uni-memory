# uni-memory 管理台设计

## 视觉与布局

- 使用 uni-memory 名称和层叠图标。浅色界面以白色内容区、淡灰侧栏、近黑文字和细分隔线为主。
- 使用系统无衬线字体。正文和控件采用 14 px，页面标题 30 px，次级信息 12–14 px。字体保留中文系统回退。
- 以 4 px 为间距基础。字段与按钮为 6 px 圆角，面板和弹窗为 12 px。表格行密度高于记忆正文，正文可换行。
- 桌面侧栏容纳记忆库、客户端访问、服务状态和请求审计。窄屏将导航移到上方，表格可横向滚动，详情位于列表下方。
- 近黑用于主操作，红色用于错误和破坏性操作，绿色和琥珀色用于状态。颜色配合文字，焦点有明显轮廓。

界面用 shadcn-vue 的组件模式、Reka UI 和 Tailwind。实际主题变量集中在 [web/src/style.css](web/src/style.css)。改动主题时同步更新本说明。

## 上游参考

从 [OpenAI 官方设计指南](https://openai.com/brand/) 参考视觉层级和标识留白。从 [OpenDesign 的 OpenAI DESIGN.md](https://github.com/nexu-io/open-design/blob/10f3f96e7d3cadcadd25b2b2f3a188c96877be0e/plugins/_official/design-systems/openai/DESIGN.md) 参考中性色、边框和圆角。更新时核对上游后调整项目主题并更新所引用的提交。
