# 再用工位的依赖类型适配与条件产物加载

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

长度域闭合，Segment 的 lo/hi 是半开覆盖。legacy 每次至多四项，可请求任意合法连续范围并固定试件读两段。wide 一次至多八项，也支持分段。proof 作用于指定实例。loaded 只表读入产物。条件产物可以保留参数化派发，不必按每个数值单独出包。

## 读取资料

fixtures/wire.json 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON。测试只用回环地址重新传送字节。channel 标明记录种类，session 是来源局部键，record 为原记录。分片边界没有消息含义。

使用 Node.js 24.22.2 和标准库。运行 node --test 核对输入及回环通信，运行 node input.mjs 查看输入摘要。读取入口也接受同结构资料目录。manifest.json 保存规程和记录原件的 SHA-256。
