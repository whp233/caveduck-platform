X-Share 自助奖励通道 — 完整契约（离线复原，来自 eden_raw chunks）

【1】特性开关（campaign 数据源）
GET /api/features/x_share.access   （module 48005 定义，key = module 65803 u3 = "x_share.access"）
响应：{"success":true,"item":{"key":"x_share.access","is_on":<bool>,"data":<obj|null>}}
data 形状（on 时）：{"starts_at":<iso>,"ends_at":<iso>,"reward_amount":<num>,"last_submission":{"local_date":<date>,"reward_amount":<num>}}
up() 逻辑（chunk 5462 @37969 module 67848）：
  enabled=false, rewardAmount=0, maxAmount=0, period=null, lastSubmission=null  // 默认值
  period = {startsAt, lastDay: ends_at-1ms, days: round((ends-starts)/86400000)}  仅当 starts_at<ends_at
  rewardAmount = data.reward_amount
  maxAmount = rewardAmount * days
  lastSubmission = {localDate, rewardAmount}
  => 若 is_on=false 或 period 无效 → 返回全 disabled 的默认对象（前端活动卡片直接 return null 不渲染）

【2】我参加了吗 / 提报
GET /api/user/x-share-submissions  → 405（无 GET，只有 POST）
POST /api/user/x-share-submissions
  headers: Content-Type: application/json
  body: {"url": <x.com 帖子链接>, "photocard_claimed": <bool>, "time_zone": <IANA tz>}
  响应：{"item":{"id","tweet_id","url","photocard_claimed","reward_amount","local_date","created_at"}}
  错误码 → 前端映射（chunk 5462 @43672 module k）：
    INVALID_URL / DUPLICATE_SUBMISSION(=DUPLICATE) / DAILY_LIMIT_REACHED(=DAILY_LIMIT) /
    POST_NOT_ACCESSIBLE(=NOT_ACCESSIBLE) / MISSING_HASHTAG / MISSING_SHARE_LINK / MISSING_PHOTO /
    VERIFICATION_UNAVAILABLE(=VERIFY_UNAVAILABLE) / UNKNOWN
  201 = 响应体无 item（解析失败抛出 XShareApiError code=UNKNOWN status=201）

【3】帖子预检（可选，前端预览用）
GET /api/x-share-previews?url=<urlencode>
  响应 item：{"author_name","author_handle","text","verified":<bool>,"failure_reason"}
  failure_reason 枚举：not_accessible | missing_hashtag | missing_share_link | missing_photo | unavailable

【4】短链（分享按钮用）
POST /api/user/short-links  body {"path": <作品路径>} → {"item":{"url"}}

【5】审核/资格硬性条件（i18n xShare 文案确认）
- 必须是公开（非锁定）的 X 帖子，含 #EdenChat 标签、含 EdenChat 作品链接、含图片（照片卡图片）—— 缺一即 MISSING_*
- 每账号每天一次（daily limit），同一 X 帖不可重复提交
- 提交后 7 天内持续审核，删帖/转私密即收回点数并禁止再参加
- 勾选 photocard_claimed 但帖中无图 → 可能限制参加

【6】配套支付侧奖励端点（chunk 29890）
GET /api/user/payment/alipay-launch-bonus → {success, item:{eligible:<bool>}}
GET /api/user/payment/first-purchase-bonus → {success, item:{state:"eligible"|"received"|"expired", ends_at}}
GET /api/user/balance → item:{cash_balance,reward_balance,total_balance,free_chat_remaining,message_cost,messages_available,costs{text_message,chat_manager_director,generation_correction}}
GET /api/user/referral-code → item{code,reward_amount} ; GET /api/users/me/referral → {item,eligible,ineligible_reason}

【7】本次线上实测（账号 57d5ea98 OAuth active，HK）：
/api/features/x_share.access → 200 {"is_on":false}（无 data）
/api/user/x-share-submissions GET → 405
/api/user/payment/alipay-launch-bonus → 200 {"eligible":false}
/api/user/payment/first-purchase-bonus → 200 {"state":"expired","ends_at":"2026-11-19T07:13:03.643Z"}
/api/user/balance → reward_balance 11.95 / cash 0 / free_chat_remaining 10 / message_cost 10 / messages_available 1
