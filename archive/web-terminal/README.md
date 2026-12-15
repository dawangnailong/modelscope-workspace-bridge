# Archived: -proxy-8090 web-terminal channel (v0.3.0)

`extension/operator.js` drove a web-terminal page assumed to be served at
`https://<instance>-proxy-8090.dsw-gateway-cn-hangzhou.data.aliyun.com/` with
`/api/sessions`, `/api/files/*` and `/api/ws/term`.

That page was not available in the current ModelScope code workspace flow
(opening it failed; the new workspace embeds the web IDE at
`www.modelscope.cn/notebook/main.html` instead). The file is kept for
reference only. Active bridging targets the web IDE iframe inside
`modelscope.cn/code/workspace`.
