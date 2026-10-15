<!-- 验证：危险协议链接：javascript/vbscript/data 全部失效 -->

# 危险协议（安全样本，不构成攻击面）

[js](javascript:alert(1))

[vbs](vbscript:msgbox(1))

[data](data:text/html;base64,PHNjcmlwdD4=)

渲染后不得存在可点击的危险协议。
