// Gemini 页面改版时的默认选择器。
// 不想改插件也可以：在 bridge_workspace/selectors.json 里覆盖（热更新，约 10 秒生效，见 README）。
// 每一项是候选列表，按顺序尝试；文本匹配同时兼容中英文界面。
window.GWB_SELECTORS = {
  editor: [
    "rich-textarea div[contenteditable='true']",
    "div[role='textbox'][contenteditable='true']",
    "div[aria-label*='为 Gemini 输入提示']",
    "div[aria-label*='Enter a prompt']",
    "div[contenteditable='true']",
    "textarea"
  ],
  sendButton: [
    "button[data-test-id='send-button']",
    "button.send-button",
    "button[aria-label*='Send']",
    "button[aria-label*='发送']",
    "button[aria-label*='Submit']",
    "button[aria-label*='提交']"
  ],
  sendButtonText: /send|发送|submit|提交/i,
  stopButton: [
    "button[aria-label*='Stop']",
    "button[aria-label*='停止']",
    "button.stop"
  ],
  newChat: [
    "[data-test-id='new-chat-button'] a",
    "[data-test-id='new-chat-button'] button",
    "[data-test-id='new-chat-button'] [role='button']",
    "[data-test-id='new-chat-button'] [tabindex='0']",
    "a[aria-label*='New chat']",
    "a[aria-label*='发起新对话']",
    "a[aria-label*='新对话']",
    "button[aria-label*='New chat']",
    "button[aria-label*='发起新对话']",
    "button[aria-label*='新对话']",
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
  generatedImage: [
    "generated-image img",
    "single-image img",
    ".generated-image img",
    "img.image",
    "img"
  ],
  // 生成图片的外层容器（悬停后才出现下载按钮）
  imageContainer: ["generated-image", "single-image", ".generated-image", ".image-container"],
  // Gemini 自带的「下载完整尺寸图片」按钮，=s0 取原图失败时的兜底
  downloadButton: [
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
  // 额度用完 / 被限制
  quotaText: /(limit resets|reached your (daily )?limit|can create more images as soon as|image generation limit|已达到.{0,8}限额|额度.{0,6}(用完|重置)|达到.{0,6}上限|生成图片的次数.{0,10}(上限|限制))/i,
  // 模型拒绝 / 无法生成
  refusalText: /(i can't (create|generate|help)|i'm not able to (create|generate)|unable to generate|无法(为你)?生成|不能生成|我无法帮)/i
};
