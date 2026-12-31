// Gemini 页面改版时的默认选择器。
// 不想改插件也可以：在 bridge_workspace/selectors.json 里覆盖（热更新，约 10 秒生效，见 README）。
// 每一项是候选列表，按顺序尝试；文本匹配同时兼容中英文界面。
window.GWB_SELECTORS = {
  editor: [
    "[data-test-id='prompt-input'][contenteditable='true']",
    "rich-textarea div[contenteditable='true']",
    "div[data-lexical-editor='true'][contenteditable='true']",
    "div[role='textbox'][contenteditable='true']",
    "div[aria-label*='为 Gemini 输入提示']",
    "div[aria-label*='问问 Gemini']",
    "div[aria-label*='Enter a prompt']",
    "div[aria-label*='Ask Gemini']",
    "div[contenteditable='true']",
    "textarea"
  ],
  sendButton: [
    "button[data-test-id*='send-button']",
    "button[data-test-id='send-button']",
    "button.send-button",
    "button[aria-label*='Send']",
    "button[aria-label*='发送']",
    "button[aria-label*='Submit']",
    "button[aria-label*='提交']"
  ],
  sendButtonText: /send|发送|submit|提交/i,
  stopButton: [
    "button[data-test-id='stop-button']",
    "button[aria-label*='Stop response']",
    "button[aria-label*='停止回答']",
    "button[aria-label*='Stop']",
    "button[aria-label*='停止']",
    "button.stop"
  ],
  newChat: [
    "a[data-test-id='new-chat-button']",
    "button[data-test-id='new-chat-button']",
    "[data-test-id='new-chat-button'] a",
    "[data-test-id='new-chat-button'] button",
    "[data-test-id='new-chat-button'] [role='button']",
    "[data-test-id='new-chat-button'] [tabindex='0']",
    "a[aria-label*='New chat']:not([data-test-id='side-nav-sparkle-button'])",
    "a[aria-label*='发起新对话']:not([data-test-id='side-nav-sparkle-button'])",
    "a[aria-label*='新对话']:not([data-test-id='side-nav-sparkle-button'])",
    "button[aria-label*='New chat']:not([data-test-id='side-nav-sparkle-button'])",
    "button[aria-label*='发起新对话']:not([data-test-id='side-nav-sparkle-button'])",
    "button[aria-label*='新对话']:not([data-test-id='side-nav-sparkle-button'])",
    "[data-test-id='new-chat-button']"
  ],
  newChatText: /^(new chat|发起新对话|新对话|新聊天)$/i,
  // 只在空白的新对话页出现（先「发起新对话」再点它）；要点里面的 button，不是外层 div 容器
  tempChat: [
    "[data-test-id='temp-chat-button-container'] button",
    "[data-test-id='temp-chat-button']",
    "[data-test-id*='temp-chat'] button",
    "top-bar-actions button[aria-label*='临时']",
    "top-bar-actions button[aria-label*='Temporary']",
    "button[aria-label*='Temporary chat']",
    "button[aria-label*='临时对话']",
    "button[aria-label*='临时聊天']"
  ],
  tempChatText: /temporary chat|临时对话|临时聊天/i,
  // 临时对话处于开启状态时页面上会出现的提示
  tempActiveText: /(you're in a temporary chat|temporary chats? (won't|aren't)|当前是临时对话|临时对话不会|临时对话中)/i,
  inputArea: [
    "input-area-v2",
    "input-container",
    ".input-area",
    "fieldset",
    "form"
  ],
  uploadMenuButton: [
    "button[aria-label='上传和工具']",
    "button[aria-label*='Upload and tools']",
    "button[aria-label*='Upload']:not([aria-label*='lightbox'])",
    "button[aria-label*='上传']:not([aria-label*='灯箱'])",
    "button[aria-label*='Add files']",
    "button[aria-label*='添加文件']",
    "button[aria-label*='Open upload file menu']",
    "button[aria-label*='打开文件上传菜单']"
  ],
  filePreview: [
    "[data-test-id='attachment-tile']",
    "uploader-file-preview",
    "[data-test-id*='file-preview']",
    ".file-preview",
    ".image-preview",
    "img[src^='blob:']",
    "img[src^='data:image']"
  ],
  uploadBusy: [
    "[role='progressbar']",
    "mat-progress-spinner",
    "mat-spinner",
    ".loading"
  ],
  response: ["model-response", "[data-test-id='model-response']"],
  // 2026-12-08 改版（Nano Banana 3）后一次可出 4 张（Pro/Ultra 10 张）并排；容器名未知，多给候选，最后兜底任意大图
  generatedImage: [
    "[data-test-id*='generated-image'] img",
    "generated-image img",
    "image-grid img",
    "[data-test-id*='image-grid'] img",
    "[data-test-id*='image-card'] img",
    "single-image img",
    ".generated-image img",
    "img.image",
    "img[src^='blob:']",
    "img[src*='googleusercontent']",
    "img"
  ],
  // 生成图片的外层容器（悬停后才出现下载按钮）
  imageContainer: ["[data-test-id*='generated-image']", "generated-image", "single-image", "[data-test-id*='image-card']", "image-card", ".generated-image", ".image-container", "figure"],
  // 图片仍在生成/加载的占位（多图时逐张出现）
  imageLoading: ["[data-test-id*='image-loading']", "[data-test-id*='placeholder']", "image-placeholder", ".image-placeholder", ".loading-image", "mat-progress-spinner", "mat-spinner"],
  // 单张图上的「更多」菜单（新版下载可能收在这里）
  imageMoreButton: ["button[aria-label*='More options']", "button[aria-label*='更多选项']", "button[aria-label*='更多操作']", "button[aria-label='更多']", "button[aria-label='More']"],
  // 误开的全屏编辑器 / 灯箱，开新任务和取图前关掉
  overlay: ["image-editor", "[data-test-id*='image-editor']", "[data-test-id*='immersive']", "[data-test-id*='lightbox']", ".cdk-overlay-pane [role='dialog']", "[role='dialog'][aria-modal='true']"],
  overlayCloseButton: ["button[aria-label*='Close']", "button[aria-label*='关闭']", "button[aria-label*='Back']", "button[aria-label*='返回']"],
  // Gemini 自带的「下载完整尺寸图片」按钮，=s0 取原图失败时的兜底
  downloadButton: [
    "button[data-test-id='download-generated-image-button']",
    "[data-test-id='download-generated-image-button'] button",
    "download-generated-image-button button",
    "button[aria-label*='Download full size']",
    "button[aria-label*='下载完整尺寸']",
    "button[aria-label*='Download image']",
    "button[aria-label*='下载图片']",
    "button[aria-label*='Download']",
    "button[aria-label*='下载']"
  ],
  downloadText: /download full size|download image|下载完整尺寸|下载图片|^download$|^下载$/i,
  // 「更多」菜单里的下载项
  downloadMenuText: /download|下载/i,
  // 额度用完 / 被限制
  quotaText: /(limit resets|reached your (daily )?limit|can create more images as soon as|image generation limit|已达到.{0,8}限额|额度.{0,6}(用完|重置)|达到.{0,6}上限|生成图片的次数.{0,10}(上限|限制))/i,
  // 模型拒绝 / 无法生成
  refusalText: /(i can't (create|generate|help)|i'm not able to (create|generate)|unable to generate|无法(为你)?生成|不能生成|我无法帮)/i
};
