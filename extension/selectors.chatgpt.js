// ChatGPT (chatgpt.com) 网页端默认选择器。
// 页面改版时不用改插件：在 bridge_workspace/selectors.chatgpt.json 里覆盖（热更新，约 10 秒生效）。
window.GWB_SELECTORS = {
  editor: [
    "#prompt-textarea",
    "div.ProseMirror[contenteditable='true']",
    "div[contenteditable='true'][data-id='root']",
    "textarea[data-id='root']",
    "form div[contenteditable='true']",
    "form textarea"
  ],
  sendButton: [
    "button[data-testid='send-button']",
    "#composer-submit-button",
    "button[aria-label*='Send prompt']",
    "button[aria-label*='Send message']",
    "button[aria-label*='发送提示']",
    "button[aria-label*='发送消息']",
    "button[aria-label*='发送']"
  ],
  sendButtonText: /send|发送|submit|提交/i,
  stopButton: [
    "button[data-testid='stop-button']",
    "button[aria-label*='Stop streaming']",
    "button[aria-label*='Stop generating']",
    "button[aria-label*='停止生成']",
    "button[aria-label*='停止']"
  ],
  newChat: [
    "a[data-testid='create-new-chat-button']",
    "button[data-testid='create-new-chat-button']",
    "a[aria-label*='New chat']",
    "button[aria-label*='New chat']",
    "a[aria-label*='新聊天']",
    "button[aria-label*='新聊天']",
    "a[aria-label*='新对话']",
    "button[aria-label*='新对话']"
  ],
  newChatText: /^(new chat|新聊天|新对话|发起新对话)$/i,
  tempChat: [
    "button[aria-label*='Turn on temporary chat']",
    "button[aria-label*='Temporary chat']",
    "button[aria-label*='临时聊天']",
    "button[aria-label*='临时对话']"
  ],
  tempChatText: /temporary chat|临时聊天|临时对话/i,
  tempActiveText: /(temporary chat|this chat won't appear in history|临时聊天|临时对话|不会显示在历史记录中|不会保存在历史记录)/i,
  inputArea: [
    "form[data-type='unified-composer']",
    "main form",
    "form"
  ],
  uploadMenuButton: [
    "button[data-testid='composer-plus-btn']",
    "#composer-plus-btn",
    "button[aria-label*='Add photos']",
    "button[aria-label*='Attach files']",
    "button[aria-label*='Upload']",
    "button[aria-label*='添加照片']",
    "button[aria-label*='添加文件']",
    "button[aria-label*='上传']"
  ],
  toolsButton: [
    "button[data-testid='composer-action-tools']",
    "button[aria-label*='Tools']",
    "button[aria-label*='工具']",
    "button[data-testid='composer-plus-btn']",
    "#composer-plus-btn"
  ],
  createImageText: /^(create image|generate image|创建图片|生成图片)$/i,
  createImageActive: [
    "button[aria-label*='Remove Create image']",
    "button[aria-label*='移除创建图片']",
    "button[aria-label*='取消创建图片']",
    "[data-testid*='image-gen']"
  ],
  filePreview: [
    "[data-testid='composer-attachment']",
    "[data-testid*='attachment'] img",
    "form img[src^='blob:']",
    "form img[src^='data:image']",
    "form img[src*='oaiusercontent.com']",
    "form img[src*='estuary/content']"
  ],
  uploadBusy: [
    "[role='progressbar']",
    "svg.animate-spin",
    ".animate-spin",
    "[aria-label*='Uploading']",
    "[aria-label*='正在上传']"
  ],
  response: [
    "[data-testid='generated-image-gallery']",
    "[data-message-author-role='assistant']",
    "article[data-turn='assistant']"
  ],
  generatedImage: [
    "[data-testid='generated-image-preview'] img",
    "[data-testid='generated-image-gallery'] img",
    "img[src*='estuary/content']",
    "img[src*='oaiusercontent.com']",
    "img[alt*='已生成图像']",
    "img[alt*='Generated image']",
    "img[alt*='生成的图片']",
    "img[alt*='图片']",
    "img"
  ],
  imageContainer: [
    "[data-testid='generated-image-gallery']",
    "[data-testid='generated-image-preview']",
    "[data-testid*='image']",
    "figure",
    ".group\\/imagegen-image",
    "div"
  ],
  downloadButton: [
    "button[aria-label*='Download this image']",
    "button[aria-label*='Download image']",
    "a[download]",
    "button[aria-label*='Download']",
    "button[aria-label*='下载此图片']",
    "button[aria-label*='下载图片']",
    "button[aria-label*='下载']"
  ],
  downloadText: /download this image|download image|下载此图片|下载图片|^download$|^下载$/i,
  // ChatGPT 渐进式生图阶段的文字提示
  imageBusyText: /(creating image|generating image|getting started|正在创建图片|正在生成图片|图片生成中)/i,
  // 额度用完 / 限流
  quotaText: /(hit the .* limit|reached your .* limit|image generation limit|too many requests|try again (in|after)|limit resets|please wait \d+ (minute|hour)|请稍后再试|已达到.{0,10}(上限|限制|限额)|生成图片的次数.{0,10}(上限|限制)|额度.{0,6}(用完|重置))/i,
  // 内容政策拒绝 / 无法生成
  refusalText: /(didn't follow our content policy|violates our content policies|can't generate this image|cannot generate this image|unable to generate|i can't (create|generate|help)|不符合.{0,8}内容政策|违反.{0,8}政策|无法(为你)?生成|不能生成)/i,
  // 人机校验 / 登录失效（不尝试绕过，触发后自动暂停交由人工处理）
  challengeText: /(verify you are human|checking your browser|cloudflare|unusual activity|please log in|sign in to continue|验证您是真人|请先登录|登录以继续)/i
};
