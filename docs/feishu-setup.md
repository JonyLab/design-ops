# 用飞书当聊天平台

整条流水线可以全放在飞书里：需求在 Meegle（飞书项目），PRD、预审文档、台账、周报在飞书文档和多维表格，机器人也在飞书。这页讲怎么把机器人从 Slack 换成飞书。

机器人用飞书的**长连接**收按钮回调，和 Slack 的 Socket Mode 一样，不需要公网地址，跑在自己电脑上就行。

## 1. 建应用

1. 打开 [飞书开发者后台](https://open.feishu.cn/app)（国际版 Lark：[Lark 开发者后台](https://open.larksuite.com/app)），创建**企业自建应用**，名字叫「设计助手」（随意）。
2. 「添加应用能力」里加上**机器人**。
3. 「凭证与基础信息」里记下 **App ID** 和 **App Secret**。

## 2. 开权限

在「权限管理」里开通下面这些（名称以后台显示为准）：

| 用来做什么 | 权限 |
| --- | --- |
| 以机器人身份私信设计师和产品 | 以应用的身份发消息（`im:message:send_as_bot`） |
| 更新卡片、回复消息 | 获取与发送单聊、群组消息（`im:message`） |
| 发出稿截图 | 获取与上传图片或文件资源（`im:resource`） |
| 按邮箱找到设计师和产品 | 通过手机号或邮箱获取用户 ID（`contact:user.id:readonly`） |
| 显示产品的名字（催一下时称呼对方） | 获取用户基本信息（`contact:user.base:readonly`） |
| （可选）研发、产品私信 Tog 问设计问题 | 读取用户发给机器人的单聊消息（`im:message.p2p_msg:readonly`）；认出提问人是不是产品要读邮箱（`contact:user.email:readonly`） |
| （可选）看板「转给其他设计师」按姓名搜同事 | 获取部门基础信息、获取用户邮箱信息（`contact:department.base:readonly`、`contact:user.email:readonly`）。不开也能用，转交时手填对方邮箱 |

## 3. 配回调

「事件与回调」里：

1. **订阅方式**选「使用长连接接收事件 / 回调」。
2. **回调配置**里添加「卡片回传交互」（`card.action.trigger`）。
3. （可选，要让研发、产品私信 Tog 提问时）**事件配置**里添加「接收消息」（`im.message.receive_v1`）。机器人只看单聊里的文字消息，不读群聊。不加这一条，Tog 只发消息、收按钮点击，不读聊天内容。

## 4. 发布

创建版本并发布。**可用范围**至少包括设计师本人和会收到问题的产品经理，否则机器人私信不到他们。

## 5. 本机配置

把凭证存进钥匙串（不写进任何文件）：

```bash
security add-generic-password -s prd-review-feishu-app-id -a "$USER" -w
```

```bash
security add-generic-password -s prd-review-feishu-app-secret -a "$USER" -w
```

`config.env` 里：

```bash
CHAT=feishu
DESIGNER_EMAIL=你在飞书里的邮箱
# 国际版 Lark 再加一行：FEISHU_DOMAIN=lark
```

然后照常部署：

```bash
scripts/deploy-bot.sh
```

## 和 Slack 版的区别

| | Slack | 飞书 |
| --- | --- | --- |
| 「开始出稿」「发给产品」「逐条回复」这类要填的 | 弹出对话框 | 在会话里发一张表单卡片，填完点提交，卡片变成「已提交」 |
| 页面清单多选 | 10 项一组，超出分成几组 | 一个下拉多选放下全部 |
| 表单校验没过（比如一页都没勾） | 错误显示在对应字段下 | 顶部弹出提示，卡片保留，改完再提交 |
| 在消息下回复一句 | 消息串 | 引用回复 |
| 看板「去 Slack」按钮 | 跳到那条消息 | 跳到和机器人的会话（飞书没有单条消息的链接） |

## 还没在真实飞书里跑过的地方

卡片的结构和回调处理有自动化检查，但写这份代码时没有接真实的飞书应用。第一次用时请留意：

- 卡片发不出去、提示格式错误：多半是某个组件的字段名和飞书当前版本不一致，看 `~/Library/Logs/prd-review-bot.log` 里飞书返回的错误码，改 `bot/src/chat/feishu.ts`。
- 按钮点了没反应：检查第 3 步的长连接和「卡片回传交互」是否都开了，应用是否已发布新版本。
