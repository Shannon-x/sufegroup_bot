# 小菲机器人 · Telegram Group Bot

> 功能完整的 Telegram 群组管理机器人，支持入群验证、内容过滤、防刷屏、等级积分、抽奖，以及 **Telegram Mini App 可视化管理面板**。

[![Release](https://img.shields.io/github/v/release/Shannon-x/sufegroup_bot)](https://github.com/Shannon-x/sufegroup_bot/releases)
[![Docker Image](https://img.shields.io/badge/ghcr.io-latest-blue)](https://ghcr.io/shannon-x/sufegroup_bot)
[![License](https://img.shields.io/github/license/Shannon-x/sufegroup_bot)](LICENSE)

---

## 功能概览

| 模块 | 功能 |
|------|------|
| **入群验证** | Mini App 内嵌 Cloudflare Turnstile 人机验证，无需跳出 TG，超时自动踢 |
| **内容过滤** | 内置垃圾广告识别、链接/邀请/手机号/频道转发拦截、自定义关键词 |
| **防刷屏** | 滑动窗口频率限制，自动警告/禁言/封禁 |
| **等级系统** | 发言获取经验值，自动升级，可自定义各级称号 |
| **每日签到** | 连续签到积分奖励，7天/30天里程碑加成 |
| **抽奖系统** | 等级门槛、积分花费、自动/手动开奖，群内公告 |
| **排行榜**   | Mini App 内嵌可视化群大盘：支持经验榜与资产榜展示及排名查询 |
| **Mini App** | Telegram 内嵌可视化管理面板全集成 |
| **权限控制** | 每个 API 端点实时验证 Telegram 管理员身份 |
| **清理已注销账号** | 每天凌晨自动移除群内已注销（含被 Telegram 封号）的账号，可按群关闭 |
| **审计日志** | 所有管理操作记录，90 天自动清理 |
| **Chatwoot 网关** | 可选：拦截 Chatwoot Telegram inbox 私聊消息，未验证用户不进 Chatwoot（[部署说明](docs/CHATWOOT_TELEGRAM_GATEWAY_GUIDE.md)）|

---

## Mini App 管理面板

在机器人私聊中点击 **📱 管理面板** 按钮即可打开，支持亮色/暗色主题自动切换。

| 标签页 | 功能 |
|--------|------|
| ⚙️ **设置** | 开关入群验证、调整验证时长、超时处理方式 |
| 🛡 **过滤** | 总开关、链接/邀请/手机号/频道转发开关、违规处理方式、自定义关键词管理 |
| 🌊 **刷屏** | 防刷屏总开关、消息频率预设、触发后操作、禁言时长 |
| 🏷 **称号** | 查看/添加/修改/删除等级称号，点击列表行直接填入编辑框，恢复默认 |
| 🎰 **抽奖** | 查看进行中的抽奖、立即开奖、取消抽奖、创建新抽奖 |

**权限隔离**：Mini App 只展示当前登录用户**担任管理员**的群组，其他群组不可见。

---

## 技术栈

- **运行时**：Node.js 20 + TypeScript
- **Bot 框架**：grammY
- **Web 框架**：Fastify + EJS
- **数据库**：PostgreSQL 16 + TypeORM
- **缓存**：Redis 7
- **验证**：Cloudflare Turnstile + Telegram WebApp initData HMAC
- **容器化**：Docker + Docker Compose
- **CI/CD**：GitHub Actions → ghcr.io

---

## 快速部署

### 前置要求

- Linux 服务器（1 GB+ RAM）
- Docker + Docker Compose
- 域名 + SSL 证书（Webhook 必须 HTTPS）
- Telegram Bot Token（[@BotFather](https://t.me/botfather)）
- Cloudflare Turnstile 密钥（[控制台](https://dash.cloudflare.com/)）

### 1. 拉取镜像与配置文件

```bash
mkdir sufegroup-bot && cd sufegroup-bot

# 下载生产配置
curl -LO https://raw.githubusercontent.com/Shannon-x/sufegroup_bot/master/docker-compose.prod.yml
curl -LO https://raw.githubusercontent.com/Shannon-x/sufegroup_bot/master/.env.example

cp .env.example .env
nano .env
```

### 2. 必填环境变量

```env
# Telegram 机器人
BOT_TOKEN=your_bot_token          # 从 @BotFather 获取
BOT_USERNAME=your_bot_username    # 不带 @
BOT_WEBHOOK_DOMAIN=https://your-domain.com
BOT_WEBHOOK_SECRET=random_string  # openssl rand -hex 32
BOT_MINIAPP_SHORT_NAME=app        # BotFather 中配置的 Web App 短名称 (强烈推荐)

# 数据库
DB_PASSWORD=strong_password       # openssl rand -hex 16

# Redis
REDIS_PASSWORD=strong_password    # openssl rand -hex 16

# Cloudflare Turnstile
TURNSTILE_SITE_KEY=your_site_key
TURNSTILE_SECRET_KEY=your_secret_key

# hCaptcha (选填：为电脑端用户提供备用双轨验证方案)
HCAPTCHA_SITE_KEY=your_hcaptcha_sitekey
HCAPTCHA_SECRET_KEY=your_hcaptcha_secret

# 安全密钥
JWT_SECRET=random_string          # openssl rand -hex 32
HMAC_SECRET=random_string         # openssl rand -hex 32
```

### 3. 启动服务

```bash
docker compose -f docker-compose.prod.yml up -d

# 查看日志
docker compose -f docker-compose.prod.yml logs -f bot

# 健康检查
curl http://localhost:8080/health
```

### 4. Nginx 反向代理

```nginx
server {
    listen 443 ssl http2;
    server_name your-domain.com;

    ssl_certificate     /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;

    location / {
        proxy_pass         http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
    }
}

server {
    listen 80;
    server_name your-domain.com;
    return 301 https://$host$request_uri;
}
```

### 从源码构建

```bash
git clone https://github.com/Shannon-x/sufegroup_bot.git
cd sufegroup_bot
cp .env.example .env
nano .env

docker compose build
docker compose up -d
docker compose up -d
```

---

## 🚀 版本升级指南 (至 v1.3.x+)

最新的版本中，我们对整个流程进行了极大的翻新。过去用户点击入群验证需要跳转到第三方浏览器，而从新版开始，**入群验证**与群成员的数据**排行榜**都已经被完全整合进了 Telegram 自带的 Mini App 中，不再有割裂感！

为了让您的现有 Bot 拥抱全新的内嵌体验，老用户请按以下三步走进行快速迁移：

### 1. 配置 Telegram Web App
- 打开您的 [@BotFather](https://t.me/botfather)，发送 `/newapp` 指令（或通过 `/mybots` -> `Bot Settings` -> `Menu Button` -> `Configure menu button`）。
- 按照提示选择您的机器人，设置标题与描述。
- **Web App URL (核心)**: 这里请输入您服务署名的 URL，并加上 `/mini-app` 后缀。例如：`https://your-domain.com/mini-app`。
- **Short Name (必填)**: BotFather 会要求你设定一个短名字，比如 `app`、`verify` 或 `rank`。请记住这个名字！

### 2. 更新环境变量
用编辑器打开您服务器上的 `.env` 文件，加入您上一阶段获取到的 Short Name：
```env
BOT_MINIAPP_SHORT_NAME=您设置的短名字
```

### 3. 重启生效
更新代码后，重新编译或者拉取新镜像，并重启服务：
```bash
docker compose build  # 如果您是本地编译
docker compose up -d
```
> *注：如果您没有配置 `BOT_MINIAPP_SHORT_NAME` 这个环境变量，没关系，为了防止报错，系统会自动无损降级回旧版本的“私聊提供外部浏览器验证”的流程。*

配置了 Mini App 时，入群验证消息在「🔐 点击验证」下面还有一个「📱 打不开？点这里验证」按钮。Telegram X 等第三方客户端打不开 Mini App 链接（提示“尚未支持这种链接类型”），点这个按钮会进入机器人私聊，私聊里除了「🔐 开始验证」还有「🌐 打不开？用浏览器验证」，用浏览器完成同样的人机验证。浏览器验证链接只在本人私聊里发出，不会出现在群里。

---

## 使用说明

### 首次使用

1. 私聊机器人，发送 `/start`
2. 点击聊天框下方「**➕ 添加到群聊**」按钮，将机器人加入你的群组
3. 在群组管理员设置中将机器人设为**管理员**（需要"删除消息"和"封禁用户"权限）
4. 回到私聊，点击「**📱 管理面板**」进行配置

> ⚠️ 必须先设为管理员，否则机器人无法删除消息或封禁用户。

### 命令参考

#### 所有用户

| 命令 | 说明 |
|------|------|
| `/help` | 显示帮助信息 |
| `/checkin` | 每日签到领积分 |
| `/profile` | 查看个人等级和资料 |
| `/rank` | 活跃排行榜 |
| `/lottery list` | 查看进行中的抽奖 |
| `/join [ID]` | 参与抽奖 |

#### 管理员（群组内）

| 命令 | 说明 |
|------|------|
| `/admin` | 打开管理面板 |
| `/settings` | 查看/修改群组设置 |
| `/kick @用户 [原因]` | 踢出用户 |
| `/ban @用户 [时长] [原因]` | 封禁用户 |
| `/unban @用户` | 解封用户 |
| `/mute @用户 [时长]` | 禁言用户 |
| `/unmute @用户` | 解除禁言 |
| `/stats` | 查看群组统计 |

#### 内容过滤

| 命令 | 说明 |
|------|------|
| `/filter` | 查看过滤状态 |
| `/filter on` / `off` | 开关内容过滤 |
| `/filter add 词1 词2` | 添加自定义关键词 |
| `/filter del 词1` | 删除关键词 |
| `/filter list` | 查看关键词列表 |
| `/filter action warn\|mute\|ban` | 违规处理方式 |
| `/filter url\|invite\|phone\|forward on\|off` | 开关子规则 |
| `/filter flood on\|off` | 开关防刷屏 |
| `/filter flood limit 10 10` | 10 秒内最多 10 条 |

开启内容过滤后，内置规则也会识别没有链接的虚拟卡、订阅代付推广：组合判断支付产品、订阅/投流用途与推销话术，卖卡昵称和以 `VCC` 开头的发送者用户名（如 `@VCC4989`，不区分大小写）作为辅助线索。只有用户名或昵称可疑、或者单独提到 Claude、GPT、Visa 或虚拟卡，不会因这条规则被拦截；仍须匹配正文中的推广特征。命中后删除消息，并按已有的 `warn` / `mute` / `ban` 设置处理；不会自动开启原本关闭的过滤。

“跨境电商、AI订阅，一💳搞定”等用途清单配合“一卡搞定／通付／通用”推销句式也会被识别，无需发送者使用 VCC 用户名。单独谈论 AI 订阅、询问“一张卡能否搞定”或描述自己的支付结果，不会仅因这些词触发该组合规则。

不写用途的通用卡推广，如“VCC虚拟卡，支持USDT及多种支付场景！”，按“卡产品 + USDT 等加密货币充值 + 多种／全场景、多平台”三者同时出现识别。只提到其中一点（如“我的VCC支持USDT充值”），或以提问方式出现（“支持USDT吗？”），不会触发。

开启内容过滤后，发送者的**昵称**也会被检查。有些广告号把广告写在昵称里（如「转-手赚-5K~6折出-水果机」），正文只发「八年老店」「寻·手机店合作」这类无害的话。昵称会先去掉 `·` `-` `~` `。` 等分隔符、全角转半角、把常见谐音（`哲/浙` → 折、`简届` → 简介）还原后再匹配，分成「折扣」「黑话商品」「收益承诺」「引流」「店铺」「违禁交易」「代理IP」几类：
- 昵称里同时出现**两类及以上**：认定为广告号，入群时直接封禁（白名单用户除外），已在群里的发任何消息（包括贴纸、图片）都会被删除并封禁。群提示里不会复述这个昵称。
- 昵称里只有**一类**（比如只有「老店」「工作室」）：不处理，除非这条消息本身也可疑——词被分隔符拆开（「合·作」「免。税。」）、用谐音写折扣（「六.哲」），或同一句话 24 小时内第 3 次发——这时按群里的 `warn` / `mute` / `ban` 设置处理。

正文里把字拆开 + 谐音折扣（如「免。税。１８六.哲」），或拆开后藏着广告词（如「走.私.水.果.机.低.至.七.折」），即使昵称正常也会在第一条就被拦截；「生·日·快·乐」这类单纯装饰、「东/南/西/北」这类列举不受影响。只用「看我简介」引导去主页本身不拦截，但会和其他诈骗话术叠加计分。

招人做黑产的广告（如「一天8万多，保底6万，缺几个一起猛干的兄弟，奔驰直接提，看我剪接」）不带链接和联系方式，按两部分**同时出现**识别：一是好处，即高收入承诺、「黑U」一类黑话或提豪车；二是拉人，即「缺几个兄弟」「跟我干」或引导看主页。「简介」不论换成哪个读音相近的字（减介、剪接、捡姐……）都能认出。只有其中一部分不会触发，所以粗口、抱怨、「来几个兄弟一起拼车」「收到黑U怎么办」「一天烧了5万token」都不受影响。命中后按群里的 `warn` / `mute` / `ban` 设置处理。

更短的招人话术也会识别：「想上岸的来 稳」这类一句话招呼、「1小时2q，小白轻松上手」（q 代指千），以及「找想干事的兄弟合作」配上钱的表情或把字拆开。「想上岸的来考公群」「找几个兄弟一起合作拼车」不受影响。

推销代理 IP 的广告（如「全球230+国家动态静态住宅IP，支持免费测试」）按「代理/住宅 IP + 覆盖范围 + 试用或咨询」三者同时出现识别。讨论住宅 IP、原生 IP，或以提问、求购方式出现，不会触发。

没有正文的消息也会检查：**联系人名片**（姓名、号码、备注）、投票、地点和清单里的文字与普通消息用同一套规则。开启「手机号过滤」时，任何联系人名片都会被拦截，因为名片本身就是联系方式；关闭时，只拦姓名本身就是广告的名片（如「假币洗钱交流群🔥快递面交都可」）。

管理员的消息不受防刷屏和内容过滤影响，包括以群组身份发言的匿名管理员，以及从关联频道自动转发到讨论群的帖子。成员以自己的频道身份发言仍照常过滤。

遇到漏网广告，管理员可以**回复该广告发送 `/spam`**，删除消息、封禁发送者并记录样本。此命令需要机器人和执行者具备删除消息、封禁成员权限；记录样本不会自动生成新规则。

#### 清理已注销账号

机器人每天凌晨 4 点（北京时间）逐个核对群内有记录的成员，把已注销的账号（包括被 Telegram 封号后显示为「已注销账号」的）移出群。只是被冻结、还没有被删除的账号不算已注销，不会移除。需要机器人有「封禁用户」权限；不会在群里发通知，记录可用 `/audit` 查看。管理员账号不会被移除。

- 默认开启，管理员可用 `/settings set removeDeletedAccounts false` 关闭本群的清理，改成 `true` 重新开启。
- 默认只能核对机器人见过的人：机器人进群后加入的，或者发过言的。要核对全部成员，在 `.env` 里填写 `TELEGRAM_API_ID` 和 `TELEGRAM_API_HASH` 后重启：用自己的 Telegram 账号登录 [my.telegram.org](https://my.telegram.org)，在 API development tools 里创建应用即可获得。这两项只用来读取成员名单和移除已注销账号，机器人仍以自己的身份登录，不会登录你的账号。
- 完整名单一次最多约 1 万人，超出的部分仍按「机器人见过的人」核对。名单读取失败时也会退回这种方式。
- 如果一次核对发现超过 20 个、且超过在群人数一半的账号都“已注销”，会判定为接口异常，当天不移除任何人，只写错误日志。

#### 等级与抽奖

| 命令 | 说明 |
|------|------|
| `/title 5 🌟 活跃` | 设置 Lv.5+ 称号 |
| `/title list` | 查看所有称号 |
| `/title reset` | 恢复默认称号 |
| `/lottery create <奖品> <人数> [时长] [等级] [积分]` | 创建抽奖 |
| `/draw [ID]` | 手动开奖 |
| `/lottery cancel <ID>` | 取消抽奖 |

时长格式：`5m` = 5分钟 · `2h` = 2小时 · `1d` = 1天 · 不指定 = 永久

---

## 等级系统

### 经验获取

- 发言：1–3 XP / 条（30 秒冷却）
- 每日签到：15 XP

### 默认等级称号（可在 Mini App 自定义）

| 等级 | 默认称号 | 所需 XP |
|------|---------|---------|
| 1+ | 🌱 新手 | 0 |
| 5+ | 🌟 活跃 | 1,600 |
| 10+ | ⭐ 达人 | 8,100 |
| 20+ | 🏆 元老 | 36,100 |
| 30+ | 💎 传说 | 84,100 |
| 50+ | 👑 神话 | 240,100 |

### 签到奖励

- 基础：10 积分
- 连续签到：每天额外 +2（最多 +50）
- 7 天连续：+50 积分
- 30 天连续：+200 积分

---

## CI/CD

| 触发 | 动作 |
|------|------|
| Push 到 `master` | 类型检查 + 构建 `:dev` 镜像 |
| Push tag `v*` | 类型检查 → 构建并推送 `:版本号` + `:latest` → 创建 GitHub Release |
| PR 到 `master` | 类型检查 + lint |

### 发版

```bash
# 自动递增版本并推送 tag（触发 CI/CD）
./scripts/release.sh patch   # 1.1.0 → 1.1.1
./scripts/release.sh minor   # 1.1.0 → 1.2.0
./scripts/release.sh major   # 1.1.0 → 2.0.0
```

### 服务器更新

```bash
# 拉取最新镜像并重启
docker compose -f docker-compose.prod.yml pull
docker compose -f docker-compose.prod.yml up -d

# 指定版本
BOT_VERSION=1.2.0 docker compose -f docker-compose.prod.yml up -d
```

---

## 运维

### 数据库备份

```bash
# 备份
docker compose -f docker-compose.prod.yml exec postgres \
  pg_dump -U telegram_bot telegram_bot | gzip > backup_$(date +%Y%m%d).sql.gz

# 恢复
gunzip < backup_20240101.sql.gz | \
  docker compose -f docker-compose.prod.yml exec -T postgres \
  psql -U telegram_bot telegram_bot
```

### 日志与调试

```bash
# 实时日志
docker compose -f docker-compose.prod.yml logs -f bot --tail=100

# 开启 debug 日志（在 .env 中设置后重启）
LOG_LEVEL=debug
docker compose -f docker-compose.prod.yml restart bot
```

---

## 安全机制

- Webhook 端点验证 Telegram IP 白名单 + Secret Token
- Cloudflare Turnstile 人机验证
- Mini App `initData` HMAC-SHA256 验证（含 1 小时时效）
- 管理员权限实时验证（`getChatMember` + Redis 缓存，防 API 滥用）
- Helmet 安全响应头 + CSP（`frame-ancestors` 限制 Mini App 嵌入来源）
- HMAC 签名验证链接防伪造
- 日志敏感信息自动脱敏

---

## 许可证

MIT — 查看 [LICENSE](LICENSE)

## 联系与支持

- Telegram: [@苏菲家宽](https://t.me/isufe2)
- 官网: [sufe.pro](https://www.sufe.pro)

---

Made with ❤️ by 林青枫
