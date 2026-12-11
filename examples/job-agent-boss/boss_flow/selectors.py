"""CSS / URL constants for BOSS geek SPA (field notes + public skill docs)."""

JOBS_URL = "https://www.zhipin.com/web/geek/jobs"
JOBS_URL_OPEN = "https://www.zhipin.com/web/geek/jobs?ka=open_joblist"
CHAT_URL = "https://www.zhipin.com/web/geek/chat"
HOME_URL = "https://www.zhipin.com/"

# Search / list
JOB_CARD = "li.job-card-box"
JOB_NAME = ".job-name"
JOB_SALARY = ".job-salary"
BOSS_NAME = ".boss-name"
COMPANY_LOCATION = ".company-location"
SEARCH_INPUT = "input[placeholder='搜索职位、公司']"
BTN_START_CHAT = ".btn-startchat"

# Chat list / thread
FRIEND_CONTENT = ".friend-content"
CHAT_RECORD = ".chat-record"
MESSAGE_ITEM = ".message-item"
MESSAGE_TEXT = ".message-content .text"

# Composer — several generations of the SPA; try in order
COMPOSER_CANDIDATES = [
    "#chat-input",
    "div#chat-input[contenteditable='true']",
    "div.chat-input[contenteditable='true']",
    "div.chat-input",
    "div.chat-input textarea",
    "textarea.chat-input",
    "div[contenteditable='true'].chat-input",
    "div.boss-chat-editor div[contenteditable='true']",
    "div.chat-conversation div[contenteditable='true']",
    "textarea[placeholder*='请输入']",
    "div[contenteditable='true'][data-placeholder]",
]
SEND_BUTTON_CANDIDATES = [
    "button.btn-send",
    "div.chat-op button.btn-send",
    "button:has-text('发送')",
    "div.chat-op span:has-text('发送')",
    "div.submit-btn",
]

# Block / auth signals
SECURITY_URL_HINTS = ("/security", "_security_check", "/web/user/", "/web/passport/")
LOGIN_TITLE_HINTS = ("注册登录", "登录/注册", "验证码登录")
CAPTCHA_TEXT_HINTS = ("滑动验证", "安全验证", "请完成验证", "异常访问")
