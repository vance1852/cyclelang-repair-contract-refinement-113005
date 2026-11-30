# 再用工位的依赖类型适配与条件产物加载

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

长度域闭合，Segment 的 lo/hi 是半开覆盖。legacy 每次至多四项，可请求任意合法连续范围并固定试件读两段。wide 一次至多八项，也支持分段。proof 作用于指定实例。loaded 只表读入产物。条件产物可以保留参数化派发，不必按每个数值单独出包。

## 读取资料

fixtures/wire.json 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON。测试只用回环地址重新传送字节。channel 标明记录种类，session 是来源局部键，record 为原记录。分片边界没有消息含义。

使用 Node.js 24.22.2 和标准库。运行 node --test 核对输入及回环通信，运行 node input.mjs 查看输入摘要。读取入口也接受同结构资料目录。manifest.json 保存规程和记录原件的 SHA-256。

## 依赖契约语言（dcl/）

program.txt 即契约源稿。语句：

- `contract scan(n: 2..8, p: Part) -> Data<n,p>;` 用有界整数与实例参数限定记录长度与试件身份；
- `target 设备 scan(m: 1..4, p: Part) -> Segment<m,p>;` 设备签名；返回声明里被擦掉的长度参数（如写成 `Segment<p>`）会使相关静态保证降级为现场见证；
- `adapter 设备 accepts paired windows;` 适配能力（single/paired/triple/quadruple windows）；
- `call 名(契约(实参…));` 派发计划，实参可引用前一次调用的实际界（`first.len`、`first.part`、`second.k` 等）；
- `require complete(n) and same(part);` 约束：覆盖完整、试件同一（`same(a.part, b.part)` 为跨调用同一性）。

## 重编与执行核验

```
node bin/dclc.mjs fixtures/program.txt --target legacy --artifact-id a2 --out build/
node bin/dclrun.mjs build/artifact.json --records fixtures/records.json
node bin/dclrun.mjs build/artifact.json --wire fixtures/wire.json --requests fixtures/records.json
```

dclc 逐值判定闭合长度域，报告每条约束对所有允许输入成立（forall）、部分参数需现场见证（conditional）、部分输入无法保证（partial）或无法保证（impossible），输出向调用端暴露的有界可用条件与无法保证的输入范围。产物为参数化派发的 artifact.json 与可独立执行的 artifact.mjs（`node build/artifact.mjs 6` 给出窗口划分）。换设备契约或脚本后重编即可，examples/ 下有 wide（全域静态成立）、erased（长度声明被擦除）、dependent（依赖前次实际界）三份示例。

dclrun 核对现场记录并组装仍待证的返回：目标记录矛盾分为错误对象（WrongObject）、超出承诺（ExceedsPromise）、旧批迟到（StaleBatch）三类隔离；被隔离记录只影响所属请求，不吞掉其他独立结果；未证实的组合（覆盖缺口、同一性未见证、依赖阻塞、越约）不进入业务视图，且以非零退出。每个已交付结果可回查各约束由静态条件还是现场见证支持（provenance）。现场取数仅允许回环地址。
