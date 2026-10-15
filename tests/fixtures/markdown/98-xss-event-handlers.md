<!-- 验证：事件属性 on* 在各类标签上被剥除 -->

# 事件属性（安全样本）

<img src="x.png" onerror="alert(1)">

<div onclick="alert(2)">包裹的文本</div>

<body onload="alert(3)">文字</body>

可见文本保留，事件属性不得进入输出。
