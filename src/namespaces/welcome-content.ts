/**
 * Template content of the welcome doc created in a new user's private root.
 *
 * Language selection happens at the call site in
 * {@link NamespacesService.createUserNamespace}.
 */

const WELCOME_CONTENT_ZH = `**小黑 OmniBox —— 随时随地，万物变成记忆，记忆变成万物。**

# 一、随时随地

通过浏览器插件、移动端 App、微信 / QQ 助手、RSS 和 Open API，随手保存网页、文件、图片、录音、视频与聊天消息，选择一个最符合你日常习惯的入口，让重要信息能够随时进入小黑。

[[text-color color="var(--tt-color-text)"]++绑定微信 AI 对话助手，收藏文章后直接用语音追问++[/text-color]](https://www.omnibox.pro/docs/zh-cn/applications/wechat-ai-assistant)

[[text-color color="var(--tt-color-text)"]++绑定微信收藏助手，保存其中的内容++[/text-color]](https://www.omnibox.pro/docs/zh-cn/applications/wechat-assistant)

[[text-color color="var(--tt-color-text)"]++安装浏览器插件，一键收藏网页++[/text-color]](https://www.omnibox.pro/docs/zh-cn/browser-extension#download)

[[text-color color="var(--tt-color-text)"]++下载移动端 App，从其他应用分享到小黑++[/text-color]](https://www.omnibox.pro/docs/zh-cn/download#mobile-app)

[[text-color color="var(--tt-color-text)"]++创建 RSS 订阅文件夹，持续接收关注的内容++[/text-color]](https://www.omnibox.pro/docs/zh-cn/knowledge-base/rss-folders)

[[text-color color="var(--tt-color-text)"]++使用快捷指令，快速记录文字、录音和上传文件++[/text-color]](https://www.omnibox.pro/docs/zh-cn/shortcut)

[[text-color color="var(--tt-color-text)"]++使用 Open API，接入自己的工作流++[/text-color]](https://www.omnibox.pro/docs/zh-cn/open-api)

# 二、万物变成记忆

不只是储存，而是越用越懂你的第二大脑。

小黑会自动解析内容，生成标题、摘要和标签，并通过文件夹、智能分类和语义搜索，把散落的信息整理成随时可以找到、阅读和调用的知识。

[[text-color color="var(--tt-color-text)"]++查看支持上传的文件类型++[/text-color]](https://www.omnibox.pro/docs/zh-cn/knowledge-base/upload#supported-file-types)

小黑还能记住你的偏好。比如，你习惯先看结论，再看分析，告诉 Agent 2.1 一次，以后就不用反复交代了。

[[text-color color="var(--tt-color-text)"]++了解如何让小黑记住你的偏好++[/text-color]](https://www.omnibox.pro/docs/zh-cn/omnibox-ai/agent-2-1#agent-memory)

# 三、记忆变成万物

你可以和知识库直接对话，让小黑总结资料、比较观点、提取待办，并生成文章、报告、清单和方案。Agent 还能帮你创建、编辑、移动和整理内容，让每一份记忆重新变成有价值的成果。

例如，你可以说：

> 根据录音，生成会议记录，提取结论、待办和风险，整理成一份周报。
>
> 把最近收藏的竞品资料按公司分类。先给我整理方案，暂时不要修改。
>
> 根据选中的三篇文章，生成一份包含核心观点、启发和行动建议的读书笔记。

你还可以通过链接把整理好的文档和文件夹分享给他人。分享时开启 AI 问答，对方就能针对分享的内容向小黑提问。

[[text-color color="var(--tt-color-text)"]++了解如何分享文档和文件夹++[/text-color]](https://www.omnibox.pro/docs/zh-cn/knowledge-base/collaborations#share-documents)

在微信 AI 对话助手里，还能让小黑到点提醒你。

> 每周五下午 5 点提醒我交周报。

你负责发现和思考，小黑负责接住、整理和推进～

现在，试着收藏你的第一份资料吧。

# 四、更多

- 阅读 [++使用指南++](https://www.omnibox.pro/docs/zh-cn/)，快速掌握小黑的功能与用法
- 加入 [++黑友社区++](https://www.omnibox.pro/community/)，交流使用心得，一起让小黑变得更好
- 扫码加入小黑 OmniBox 微信用户群

<img src="\${OBB_BASE_URL}/docs/static/wechat-group.png" alt="小黑 OmniBox 微信用户群二维码" width="200" data-align="center" />

`;

const WELCOME_CONTENT_EN = `**OmniBox — anywhere, anything to memory, memory to anything.**

# 1. Anywhere

Save web pages, files, images, voice notes, videos, and messages through the browser extension, mobile App, RSS, or Open API. Choose the option that fits naturally into your workflow, so anything worth keeping can go straight into OmniBox.

[Install the browser extension to save web pages in one click](https://www.omnibox.pro/docs/browser-extension#download)

[Download the mobile app and share content from other apps](https://www.omnibox.pro/docs/download#mobile-app)

[Connect the WeChat Collection Assistant to save content from your chats](https://www.omnibox.pro/docs/applications/wechat-assistant)

[Create an RSS folder to automatically collect new content from your favorite sources](https://www.omnibox.pro/docs/knowledge-base/rss-folders)

[Use Apple Shortcuts or the Open API to connect OmniBox to your own workflows](https://www.omnibox.pro/docs/open-api#external-agent-skill)

# 2. Anything to memory

OmniBox does more than store your content. It becomes a second brain that understands you better the more you use it.

OmniBox automatically analyzes your content and generates titles, summaries, and tags. Folders, smart organization, and semantic search then turn scattered information into knowledge you can quickly find, read, and use.

# 3. Memory to anything

Chat directly with your knowledge base to summarize material, compare ideas, extract action items, and create articles, reports, checklists, or plans. The OmniBox Agent can also create, edit, move, and organize content for you, turning what you have saved into useful work.

For example, try asking:

> Based on this recording, create meeting notes with the key decisions, action items, and risks, then turn them into a weekly update.
>
> Organize the competitor research I saved recently by company. Show me your proposed structure first, but do not make any changes yet.
>
> Using the three selected articles, create reading notes that cover the main ideas, key takeaways, and recommended next steps.

You focus on discovering and thinking. OmniBox helps you capture, organize, and move things forward.

Ready to begin? Save your first item to OmniBox.

# 4. Learn more

- Read the [OmniBox User Manual](https://www.omnibox.pro/docs/) to explore features and workflows.
- Join the [OmniBox Community](https://www.omnibox.pro/community/) to share tips, ask questions, and help shape the product.


`;

// Self-hosted sites may not serve OmniBox Docs. Only use known hosted origins.
const previewOrigins = new Set([
  'https://test.omnibox.pro',
  'https://test-1.omnibox.pro',
  'https://pre.omnibox.pro',
]);

export function createWelcomeContent(baseUrl?: string) {
  const origin = baseUrl?.trim().replace(/\/+$/, '') ?? '';
  const qrOrigin = previewOrigins.has(origin)
    ? origin
    : 'https://www.omnibox.pro';
  return {
    zh: {
      name: '👏 Hi，欢迎来到小黑 OmniBox',
      content: WELCOME_CONTENT_ZH.replace('${OBB_BASE_URL}', qrOrigin),
    },
    en: {
      name: '👏 Hi, welcome to OmniBox',
      content: WELCOME_CONTENT_EN,
    },
  };
}
