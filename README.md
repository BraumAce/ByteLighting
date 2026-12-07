# ByteLighting

<p align="center">
	<img src="./src/.vuepress/public/ByteLighting.png" alt="" style="zoom:50%; width:200px; height:auto;" align="center" />
</p>
<p align="center">
    <img alt="Static Badge" src="https://img.shields.io/badge/license-MIT-%2397c900">
    <img alt="Static Badge" src="https://img.shields.io/badge/Vue-3.5-%2333a06f">
    <img alt="Static Badge" src="https://img.shields.io/badge/VuePress-2.0.0--rc.28-%233eaf7c">
    <img alt="Static Badge" src="https://img.shields.io/badge/VuePress--Theme--Hope-2.0.0--rc.106-%232980b9">
</p>

**在线地址：https://blog.bytelighting.cn**

## 简介

ByteLighting -- BraumAce's Blog，记录工程实践、知识沉淀与学习笔记。基于 VuePress 2 + [vuepress-theme-hope](https://theme-hope.vuejs.press/) 构建的以 Markdown 为中心的轻量级静态博客。

特点：
- 多样化 Markdown 拓展：自定义容器和语法拓展、集成图表、PDF阅读器、视频播放器...
- 订阅和分享：支持 Atom、JSON 和 RSS 格式的订阅流、集成各大主流媒体分享功能
- 评论系统：集成 GitHub 应用 Giscus 评论
- 客户端搜索：基于 SlimSearch 的全文索引、分词索引
- 更新时间：基于 Git 信息追加更新时间
- 音乐播放：流畅的全局音乐播放器
- 图标：集成 Iconfont 多样化图标
- SEO：集成 Umami 分析、Sitemap 生成器
- PWA：支持渐进式网络应用程序
- LLM 友好：生成 [llms.txt](https://blog.bytelighting.cn/llms.txt) 供外部 LLM 检索
- 部署：基于 GitHub 工作流的自动化部署更新

## 内容分类

- [AI](https://blog.bytelighting.cn/ai/) — 大模型应用、Prompt 工程、Agent
- [程序人生](https://blog.bytelighting.cn/program/) — 读书笔记、工具研究、杂谈
- [架构设计](https://blog.bytelighting.cn/architecture/) — 系统设计、软考系统架构师
- 计算机
  - [通用技术](https://blog.bytelighting.cn/computer/technology/) — 操作系统、设计模式、大数据
  - [算法](https://blog.bytelighting.cn/computer/algorithm/) — 算法笔记、模板、LeetCode、笔试题
  - [后端设计](https://blog.bytelighting.cn/computer/backend/) — Java、数据库、框架、项目实战

## 关于本站

- [全部文章](https://blog.bytelighting.cn/article/)
- [更新历史](https://blog.bytelighting.cn/timeline/)
- [关于作者](https://blog.bytelighting.cn/intro.html)

**本站支持：**
- Theme：[VuePress-Theme-Hope](https://theme-hope.vuejs.press/)
- 云存储：[ByteCloud](https://cloud.bytelighting.cn/)

## 勘误及提问

如果有疑问或者发现错误，可以在相应的 Issues 进行提问或勘误，也可以在 [ByteLighting](https://blog.bytelighting.cn) 网站对应的文章底部留言。

如果喜欢或者有所启发，欢迎 Star!

### GitHub Actions 双目标部署

- GitHub Pages 继续从 `gh-pages` 发布。构建使用项目路径 `/ByteLighting/`，云服务器构建保留根路径 `/`。
- 云服务器任务复用现有裸 Git 仓库及服务端发布钩子。`deploy.sh` 保留为手动备用，避免同时运行手动部署和 CI。
- 在仓库的 `blog-production` Environment 中，仅允许 `main` 部署。设置环境变量 `BLOG_REMOTE` 为博客发布仓库的 SSH 地址；设置环境 Secrets `BLOG_SSH_KEY` 和 `BLOG_SSH_KNOWN_HOSTS`。
- 使用独立 SSH 密钥，不使用管理员登录密钥。请在服务器端限制该密钥只能对单个发布仓库执行 `git-upload-pack` 和 `git-receive-pack`，并通过可信来源核对服务器主机公钥。
- 首次从 `main` 手动运行「部署文档」（手动运行只部署云服务器），核对生产域名返回新的 `deployment-version.txt` 后，再设置**仓库级** Actions 变量 `BLOG_AUTO_DEPLOY=true`。未设置时，普通推送不会触发云服务器任务。
