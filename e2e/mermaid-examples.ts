export const releaseFlow = `flowchart TD
    A[手动发起正式发布] --> B{有可发布的更新？}
    B -->|否且已交付| C[直接结束]
    B -->|是| D[构建完整包和更新包]
    D --> E[AI 分析工单及代码变更]
    E --> F[判断收录内容并写入 CHANGELOG]
    F --> G[生成用户手册及部署指南 PDF]
    G --> H[同步至 44 下载中心]

    I[每天 17:00 定时任务] --> J{有尚未同步的正式版？}
    J -->|否| C
    J -->|是| H
    H --> K[校验文件及下载链接]`;

// Each pair in edges is a directed source and target. Repeat the pair for
// distinct operations. Shared segments must not change this edge multiset.
export const controlFlows = [
  { name: '调度器与并行心跳', nodes: 13, edges: 'AB BC CD DE DF DG EH FI FJ JK JL LM MI', source: `flowchart TD
    A[执行 starfish-client run] --> B[读取 runner_config.toml]
    B --> C[连接 DolphinDB]
    C --> D[启动定时调度器]

    D --> E[每60秒发送心跳]
    D --> F[默认每2秒请求任务]
    D --> G[每1秒检查运行中任务状态]

    E --> H[(py_runner)]
    F --> I[(py_task_history)]

    F --> J{是否领取到任务}
    J -->|否| K[等待下一轮]
    J -->|是| L[启动Python子进程]
    L --> M[回报执行状态]
    M --> I` },
  { name: '校验退回与补偿', nodes: 8, edges: 'AB BC BD CE DE EF EG FB GH', source: `flowchart TD
    A[提交] --> B{资料完整}
    B -->|是| C[核验]
    B -->|否| D[补录]
    C & D --> E{可提交}
    E -->|退回| F[修订] --> B
    E -->|通过| G[保存] --> H[通知]` },
  { name: '双路审批与超时退出', nodes: 9, edges: 'AB AC BD CD DE DF FG FA EH GI', source: `flowchart LR
    A[受理] --> B[初审] & C[复查]
    B & C --> D{意见一致}
    D -->|是| E[执行]
    D -->|否| F{已超时}
    F -->|是| G[撤销]
    F -->|否| A
    E --> H[完成]
    G --> I[归档]` },
  { name: '并行调度与条件旁路', nodes: 9, edges: 'AB AC BD BE DF DG FH GH EI', source: `flowchart BT
    A[开始] --> B[调度] & C[监控]
    B --> D{需要回填历史数据}
    B --> E[当前批次]
    D -->|回填| F[读历史]
    D -->|跳过| G[读快照]
    F & G --> H[重放]
    E --> I[发布]` },
  { name: '逆向多级降级', nodes: 8, edges: 'AB BC BD DE DF FG CG EG GH', source: `flowchart RL
    A[查询] --> B{热缓存命中}
    B -->|是| C[解析]
    B -->|否| D{快照有效}
    D -->|是| E[恢复]
    D -->|否| F[拉取]
    F & C & E --> G[组装] --> H[返回]` },
  { name: '分区扫描与提前中止', nodes: 8, edges: 'AB BC BD CE CF EB FG GH DH', source: `flowchart TD
    A[初始化] --> B{有下一块}
    B -->|继续| C{格式正确}
    B -->|结束| D[汇总]
    C -->|正常| E[写入] --> B
    C -->|异常| F[记录位置] --> G[回滚]
    G & D --> H[释放资源]` },
  { name: '双入口共享判断与独立回执', nodes: 9, edges: 'AC BC CD CE DF EF AG BH FI', source: `flowchart LR
    A[批处理] & B[实时请求] --> C{额度充足}
    C -->|是| D[立即执行]
    C -->|否| E[延迟排队]
    D & E --> F[保存状态]
    A --> G[批次回执]
    B --> H[请求回执]
    F --> I[日志]` },
  { name: '并行巡检与异常升级', nodes: 10, edges: 'AB AC AD BE CF EG EH FI FJ HI', source: `flowchart TD
    A[巡检] --> B[存储] & C[网络] & D[心跳]
    B --> E{空间不足}
    C --> F{链路中断}
    E -->|正常| G[记录容量]
    E -->|不足| H[清理]
    F -->|异常| I[通知管理员]
    F -->|正常| J[记录延迟]
    H --> I` },
  { name: '手动发布与定时补同步', nodes: 11, edges: 'AB BC BD DE EF FG GH IJ JC JH HK', source: releaseFlow },
] as const;

const dataFlows = [
  { name: '三源三目标全连接', nodes: 7, edges: 'AD AE AF BD BE BF CD CE CF DG EG FG', source: `flowchart LR
    A[采集一] & B[采集二] & C[采集三] --> D[统计] & E[归档] & F[索引]
    D & E & F --> G[(结果)]` },
  { name: '冷热双写与查询合并', nodes: 9, edges: 'AC AD BC BD CE DF EG FG EH FH GI', source: `flowchart TD
    A[实时流] & B[导入文件] --> C[去重] & D[校时]
    C --> E[(热表)]
    D --> F[(历史库)]
    E & F --> G[查询] & H[对账]
    G --> I[报表]` },
  { name: '流式窗口和迟到数据', nodes: 8, edges: 'AB BC BD CE DE FC EG EH', source: `flowchart LR
    A[事件源] --> B[分区]
    B -->|按时| C[窗口计算]
    B -->|迟到| D[补算]
    C & D --> E[合并]
    F[(维度表)] --> C
    E --> G[订阅] & H[(快照)]` },
  { name: '多级血缘与交叉派生', nodes: 10, edges: 'AD AE BE BF CD CF DG EG EH FH FI GJ HJ IJ', source: `flowchart BT
    A[订单] --> D[金额] & E[渠道]
    B[客户] --> E & F[区域]
    C[退款] --> D & F
    D & E --> G[渠道收入]
    E & F --> H[区域渠道]
    F --> I[区域统计]
    G & H & I --> J[指标集]` },
  { name: '读写分离与双向同步', nodes: 6, edges: 'AB AB AC BD CE DE EF', source: `flowchart LR
    A[工作台] -->|读| B[查询服务]
    A -->|订阅| B
    A -->|写| C[写入服务]
    B --> D[(读库)]
    C --> E[(主库)]
    D <-->|同步| E
    E -.-> F[备份]` },
  { name: '事件回放与旁路审计', nodes: 8, edges: 'AB AC BD BE DF EF FG GH HB', source: `flowchart TD
    A[日志] --> B[队列] & C[审计]
    B --> D[转换] & E[清洗]
    D & E --> F[校验] --> G[(数据仓)]
    G --> H[回放]
    H -.-> B` },
  { name: '跨批次增量对账', nodes: 8, edges: 'AC BC AD BD CE DF EG FG FH', source: `flowchart RL
    A[(昨日)] & B[(今日)] --> C[新增] & D[删除]
    C --> E[写入明细]
    D --> F[变更明细]
    E & F --> G[核对总数]
    F --> H[归档]` },
  { name: '两个生产者与重复消费', nodes: 7, edges: 'AC BC CD CE CF DG EG FG', source: `flowchart LR
    A[生产者甲] & B[生产者乙] --> C[总线]
    C -->|订单| D[结算]
    C -->|成交| E[行情]
    C -->|全量| F[存档]
    D & E & F --> G[(审计库)]` },
] as const;

export const stagedFlow = `flowchart LR
    subgraph Research["研发阶段"]
        Private[(private_db)]
        Code[因子与策略代码]
        Workflow[工作流定义]
        Code --> Private
        Workflow --> Private
    end

    subgraph Review["审批阶段"]
        ReviewDB[(review_db)]
        Approval[审批处理]
        Approval --> ReviewDB
    end

    subgraph Publish["公开阶段"]
        Public[(public_db)]
    end

    subgraph Execute["执行阶段"]
        Task[计算与回测任务]
        RunDB[(run_db)]
        Task -->|运行记录| RunDB
    end

    Private -->|提审| Approval
    Approval -->|通过发布| Public
    Private -->|研发测试| Task
    Public -->|公开对象计算| Task
    Config[(config_db)] -->|执行配置| Task`;

const architectures = [
  { name: '研发审批公开与执行', nodes: 9, tips: 9, source: stagedFlow },
  { name: '双区多活与交叉复制', nodes: 8, edges: 'AB AC BD BE CE CD DF EG FG FH GH', source: `flowchart TB
    A[入口] --> B[北区] & C[南区]
    subgraph North[北部集群]
      B --> D[主服务] --> F[(北库)]
    end
    subgraph South[南部集群]
      C --> E[备用服务] --> G[(南库)]
    end
    B --> E
    C --> D
    F <--> G
    F & G --> H[监控]` },
  { name: '边缘网关与三级服务', nodes: 9, edges: 'AC AD BC BD CE DF EG EH FG FH GI HI', source: `flowchart LR
    subgraph Edge[边缘]
      A[移动端] & B[桌面端]
    end
    subgraph Core[核心]
      C[网关一] --> E[写服务]
      D[网关二] --> F[读服务]
    end
    A & B --> C & D
    E & F --> G[(缓存)] & H[(表)]
    G & H --> I[巡检]` },
  { name: '嵌套集群与定向回调', nodes: 8, edges: 'AB AC BD CE DF EF FG GA FH', source: `flowchart TB
    A[控制器] --> B[调度] & C[广播]
    subgraph Region[区域]
      subgraph Pool[执行池]
        D[节点一] & E[节点二]
      end
      D & E --> F[汇报]
    end
    B --> D
    C --> E
    F --> G[回调] --> A
    F --> H[(日志)]` },
  { name: '共享总线和独立反向通道', nodes: 7, edges: 'AC BC CD CE DF EG FA GB', source: `flowchart LR
    subgraph Clients[客户端]
      A[网页] & B[终端]
    end
    A & B --> C[消息总线]
    C --> D[任务一] & E[任务二]
    D --> F[结果一] --> A
    E --> G[结果二] --> B` },
  { name: '环形容灾', services: 4, links: 4, source: `architecture-beta
    service a(server)[Primary]
    service b(database)[Database]
    service c(database)[Mirror]
    service d(server)[Standby]
    a:R --> L:b
    b:B --> T:c
    c:L --> R:d
    d:T --> B:a` },
  { name: '四向服务网关', services: 5, links: 4, source: `architecture-beta
    service hub(server)[Gateway]
    service api(internet)[Client]
    service db(database)[Data]
    service files(disk)[Files]
    service edge(cloud)[Events]
    api:R --> L:hub
    hub:R --> L:db
    hub:B --> T:files
    edge:B --> T:hub` },
  { name: '跨区双链路', services: 6, links: 6, source: `architecture-beta
    group east(cloud)[East]
    group west(cloud)[West]
    service a(server)[API] in east
    service b(database)[Source] in east
    service c(disk)[Log] in east
    service d(server)[Reader] in west
    service e(database)[Replica] in west
    service f(disk)[Backup] in west
    a:B -- T:b
    b:B -- T:c
    d:B -- T:e
    e:B -- T:f
    b:R --> L:e
    c:R --> L:f` },
  { name: '分层存储集群', services: 7, links: 6, source: `architecture-beta
    service api(internet)[Clients]
    service hub(server)[Router]
    service a(server)[Writer]
    service b(server)[Reader]
    service db(database)[Primary]
    service replica(database)[Replica]
    service disk(disk)[Backup]
    api:B --> T:hub
    a:R -- L:hub
    hub:R -- L:b
    a:B -- T:db
    b:B -- T:replica
    hub:B -- T:disk` },
] as const;

const sequences = [
  { name: '跨服务超时与取消', messages: 8, source: `sequenceDiagram
    participant A as 调用方
    participant B as 网关
    participant C as 任务队列
    participant D as 工作进程
    A->>B: 请求
    B-)C: 投递
    C-)D: 执行
    alt 超时
      A->>B: 取消
      B-)D: 中止
      D-->>C: 释放
      C-->>A: 已取消
    else 完成
      D-->>A: 结果
    end` },
  { name: '两阶段提交与回滚', messages: 8, source: `sequenceDiagram
    autonumber
    participant A as 协调器
    participant B as 节点甲
    participant C as 节点乙
    par 检查甲
      A->>B: 准备
      B-->>A: 就绪
    and 检查乙
      A->>C: 准备
      C-->>A: 状态
    end
    alt 全部就绪
      A->>B: 提交
      A->>C: 提交
    else 任一失败
      A->>C: 回滚
      A->>B: 回滚
    end` },
  { name: '跨列回调与嵌套激活', messages: 7, source: `sequenceDiagram
    participant A as 浏览器
    participant B as 接入层
    participant C as 工作线程
    participant D as 事件库
    A->>+B: 启动
    B->>+C: 分派
    C->>+D: 写入
    D-->>-C: 确认
    C--)A: 通知
    C-->>-B: 返回编号
    B-->>-A: 完成` },
  { name: '订阅推送与反向确认', messages: 7, source: `sequenceDiagram
    participant A as 客户端
    participant B as 消息总线
    participant C as 行情服务
    participant D as 审计
    A->>B: 订阅
    C-)B: 发布
    loop 每个批次
      B-)A: 推送
      A-->>B: 确认
      B-)D: 记录
      D--)C: 通知
    end
    A->>B: 取消订阅` },
  { name: '嵌套循环与死信转移', messages: 5, source: `sequenceDiagram
    participant A as 队列
    participant B as 消费者
    participant C as 死信队列
    loop 每批
      A->>B: 拉取结果
      loop 最多三次
        B->>B: 重试
      end
      alt 耗尽
        B->>C: 转存
        C-->>A: 接管
      else 成功
        B-->>A: 确认
      end
    end` },
  { name: '并行读与可选回填', messages: 8, source: `sequenceDiagram
    participant A as 前端
    participant B as 编排层
    participant C as 缓存
    participant D as 数据库
    A->>B: 查询
    par 快照
      B->>C: 读
      C-->>B: 命中信息
    and 实时
      B->>D: 读
      D-->>B: 结果
    end
    opt 已过期
      B->>C: 回填
      C-->>B: 确认
    end
    B-->>A: 合并` },
  { name: '多方重复请求与乱序应答', messages: 8, source: `sequenceDiagram
    autonumber
    participant A as 甲
    participant B as 乙
    participant C as 路由
    participant D as 服务
    A->>C: 提交
    B->>C: 提交
    A->>C: 提交
    C->>D: 执行甲
    C->>D: 执行乙
    D-->>B: 完成乙
    D-->>A: 完成甲
    C-->>A: 去重` },
  { name: '补偿事务与跨列说明', messages: 8, source: `sequenceDiagram
    actor U as 用户
    participant A as 订单
    participant B as 库存
    participant C as 支付
    U->>A: 下单
    A->>B: 锁定
    B-->>A: 已锁定
    A->>C: 扣款
    Note over A,C: 同一订单号
    alt 失败
      C-->>A: 拒绝
      A->>B: 解锁
      A-->>U: 失败
    else 成功
      C-->>U: 返回凭证
    end` },
] as const;

// Keep diagrams small enough to diagnose from one screenshot. Count every original arrow.
export const parallelFlows = [
  { name: '四字段相邻派生', nodes: 12, edges: 'AE AF BF BG CG CH DH DE EI FI FJ GJ GK HK IL JL KL', source: `flowchart LR
    A[下单] --> E[用户] & F[渠道]
    B[曝光] --> F & G[商品]
    C[出库] --> G & H[地区]
    D[注册] --> H & E
    E & F --> I[来源分析]
    F & G --> J[渠道选品]
    G & H --> K[区域销量]
    I & J & K --> L[报表]` },
  { name: '三区交叉转发与链式同步', nodes: 11, edges: 'AB AC AD BE EH CF FI DG GJ BF BG CE CG DE DF HI IJ HK IK JK', source: `flowchart BT
    A[入口] --> B[西区] & C[东区] & D[南区]
    subgraph West[西区集群]
      B --> E[写入] --> H[(西库)]
    end
    subgraph East[东区集群]
      C --> F[写入] --> I[(东库)]
    end
    subgraph South[南区集群]
      D --> G[写入] --> J[(南库)]
    end
    B --> F & G
    C --> E & G
    D --> E & F
    H <--> I <--> J
    H & I & J --> K[监控]` },
  { name: '成对订阅和配置广播', nodes: 8, edges: 'AB BC BD CG CH DG DI EG EH EI', source: `flowchart RL
    A[事件] --> B[分流]
    subgraph Producers[发布端]
      C[订单]
      D[日志]
      E[配置]
    end
    subgraph Subscribers[订阅端]
      G[审计]
      H[交易]
      I[告警]
    end
    B --> C & D
    C --> G & H
    D --> G & I
    E -->|更新配置| G & H & I` },
  { name: '四区全连接与跨区同步', nodes: 14, edges: 'AB AC AD AE BF CG DH EI BG BH BI CF CH CI DF DG DI EF EG EH FJ GK HL IM JL LK KM JN KN LN MN', source: `flowchart TB
    A[全局入口] --> B[西区] & C[东区] & D[南区] & E[北区]
    subgraph West[西区集群]
      B --> F[写入] --> J[(西库)]
    end
    subgraph East[东区集群]
      C --> G[写入] --> K[(东库)]
    end
    subgraph South[南区集群]
      D --> H[写入] --> L[(南库)]
    end
    subgraph North[北区集群]
      E --> I[写入] --> M[(北库)]
    end
    B --> G & H & I
    C --> F & H & I
    D --> F & G & I
    E --> F & G & H
    J <--> L <--> K <--> M
    J & K & L & M --> N[监控]` },
] as const;

export const routingStress = [
  { name:'冷链配送与质检回流', nodes:10, edges:'AB BC BD DC DE EA CF CG FG GH HI HG CJ DJ IJ', source:`flowchart LR
 A[到货] --> B{温度达标}
 B -->|是| C[入库]
 B -->|否| D[隔离复检]
 D -->|放行| C
 D -->|退货| E[退回供应商]
 E -->|补发| A
 C --> F[冷藏] & G[拣货]
 F --> G
 G --> H{包装合格}
 H -->|是| I[装车]
 H -->|否| G
 C & D & I --> J[(质检记录)]` },
  { name:'双向对账与旁路核销', nodes:10, edges:'AD AE BF BD CF CE DG DH EG EI FH FI ID GJ HJ IJ', source:`flowchart TB
 A[订单] --> D[应收] & E[核销]
 B[退款] --> F[冲正] & D
 C[支付] --> F & E
 D --> G[(明细)] & H[汇总]
 E --> G & I[差异]
 F --> H & I
 I -->|重算| D
 G & H & I --> J[月报]` },
  { name:'多中心订阅与分区备份', nodes:6, edges:'AD BD GH IH AI BG DG DI HB', source:`flowchart LR
 subgraph East[华东中心]
 A[订单服务] --> D[(本地日志)]
 B[清算服务] --> D
 end
 subgraph West[西南中心]
 G[(审计库)] --> H[核验]
 I[(账本)] --> H
 end
 A -->|订单| I
 B -->|快照| G
 D --> G & I
 H -->|核验异常| B` },
] as const;

// Reconstructed from the cluster screenshot, including two undirected pool links.
export const nestedCluster = `flowchart TD
  Web[Starfish Web] --> DN1
  subgraph Cluster[DolphinDB 集群]
    subgraph DN1[数据节点 DN1]
      Main[工作流主任务] -->|submitJob| Queue[本地批处理队列]
      Queue --> A[因子计算] & B[策略回测] & C[绩效归因]
    end
    subgraph DN2[数据节点 DN2]
      P2[批处理线程池]
    end
    subgraph DN3[数据节点 DN3]
      P3[批处理线程池]
    end
    A & B & C --> DB[(分布式数据库)]
    P2 & P3 --- DB
  end`;

// Reconstructed from the screenshot of the nested batch worker pools.
export const workerPools = `flowchart TD
 Web[Web 前端] --> Now & Delay
 subgraph DB[DolphinDB Server]
 Now[立即运行] --> Submit[submitJob]
 Delay[定时运行] --> Schedule[scheduleJob]
 Submit --> Runner[工作流调度器<br/>facplf_workflow_run_helper]
 Schedule -->|到达指定时间| Runner
 Runner --> Parse[解析工作流 DAG] --> Layer[按照依赖关系分层]
 Runner -->|记录运行信息| Table[(作业运行记录表)]
 Runner -->|查询执行状态| Queue
 Layer -->|submitJob| Queue
 subgraph Pool[DDB 批处理线程池]
 Queue[批处理作业队列] --> W1[Batch Worker 1] & W2[Batch Worker 2] & W3[Batch Worker 3]
 end
 end`;

export const usageFork = `flowchart TD
  A[账号记录] --> E[增量统计与核对]
  B[用量记录] --> E
  C[项目记录] --> E
  D[额度记录] --> E
  E --> F[账号用量]
  E --> G[个人与项目用量]
  E --> H[趋势分析与异常监控]`;

export const diagramExamples = [
  { name: '资源感知与工作记忆', nodes: 7, edges: 'AB CB BD DB BE EB BF DG', source: `flowchart TD
    A[用户目标] --> B
    subgraph Agent["Freehand Agent"]
      C["Meter<br/>资源感知"] -->|Token、成本、耗时| B["大语言模型<br/>自主决策"]
      B -->|执行命令| D["Shell<br/>行动能力"]
      D -->|执行结果| B
      B -->|自主整理| E["Context<br/>工作记忆"]
      E -->|下一轮上下文| B
    end
    B --> F[最终交付]
    D --> G[文件系统、程序、API、MCP]` },
  { name: '用量分支中线', nodes: 8, edges: 'AE BE CE DE EF EG EH', source: usageFork },
  { name: '左侧退回与并行通知', nodes: 7, edges: 'AB BC CD DB DE AF FG', source: `flowchart TD
A[开始] --> B[接收任务]
B --> C[执行检查]
C --> D[校验结果]
D -->|退回| B
D --> E[提交结果]
A --> F[同步文档]
F --> G[发送通知]` },
  { name: '整理与日常工作', nodes: 6, edges: 'AB BC BD BE CF DF FA', source: `flowchart LR
    A[日常积累记忆] --> B[梦境整理]
    B --> C[精炼的长期记忆]
    B --> D[可复用的 Skill]
    B --> E[归档的旧知识]
    C --> F[日常工作]
    D --> F
    F --> A` },
  { name: '单列任务闭环', nodes: 8, edges: 'AB BC CD DE EF FG GH HA', source: `flowchart TD
    A[执行真实任务] --> B[获得结果] --> C[发现问题或有效经验] --> D[记录反馈与证据]
    D --> E[归纳原因] --> F[改进程序、提示词或工作流程] --> G[更新记忆与 Skill] --> H[下一次任务应用新经验]
    H --> A
    style D fill:#fef3c7,color:#78350f
    style F fill:#dbeafe,color:#172554
    style G fill:#dcfce7,color:#14532d` },
  { name: '效率提升与两种结果', nodes: 9, edges: 'AB BC CD DE EF FB AG GH HI', source: `flowchart TD
    A["AI 提高生产效率"] --> B["能够完成更多工作"]
    B --> C["个人与组织提高预期"]
    C --> D["竞争标准提高"]
    D --> E["产生新的工作压力"]
    E --> F["投入更多时间使用 AI"]
    F --> B

    A --> G["减少必要劳动时间"]
    G --> H["获得更多自由时间"]
    H --> I["生活、思考、体验与创造"]

    style E fill:#fee2e2,color:#7f1d1d
    style I fill:#dcfce7,color:#14532d` },
  { name: '协作与工具反馈', nodes: 9, edges: 'AB AC AD AE BF CF DF EF FG GH HI IF', source: `flowchart TD
    A["个人的目标与判断"]

    A --> B["AI 模型"]
    A --> C["Agents 平台"]
    A --> D["程序与自动化"]
    A --> E["知识与经验"]

    B --> F["多个 Agent 协作"]
    C --> F
    D --> F
    E --> F

    F --> G["持续生产产品与服务"]
    G --> H["收入与新增知识"]
    H --> I["更多算力与更完善的工具"]
    I --> F

    style A fill:#475569,color:#fff
    style F fill:#dbeafe,color:#172554
    style H fill:#dcfce7,color:#14532d` },
  ...controlFlows, ...dataFlows, ...architectures, ...sequences,
  { name: '分块存储与多副本', nodes: 10, tips: 14, source: `flowchart TB
    subgraph "客户端视角"
        FILE["large-file.zip<br/>30MB 文件"]
        PARTS["Part 1: 0-10MB<br/>Part 2: 10-20MB<br/>Part 3: 20-30MB"]
    end

    subgraph "对象存储服务"
        META["元数据服务<br/>记录对象→Block映射"]
        CHUNK1["Block 1<br/>10MB"]
        CHUNK2["Block 2<br/>10MB"]
        CHUNK3["Block 3<br/>10MB"]
    end

    subgraph "分布式存储集群"
        NODE1["存储节点 1<br/>HDD/SSD"]
        NODE2["存储节点 2<br/>HDD/SSD"]
        NODE3["存储节点 3<br/>HDD/SSD"]
        NODE4["存储节点 4<br/>HDD/SSD"]
    end

    FILE --> PARTS
    PARTS --> CHUNK1 & CHUNK2 & CHUNK3
    CHUNK1 --> NODE1 & NODE2  (多副本)
    CHUNK2 --> NODE3 & NODE4
    CHUNK3 --> NODE1 & NODE3
    META -->|"记录每个 Block 的位置和副本"| NODE1 & NODE2 & NODE3 & NODE4` },
  { name: '跨层调用与共享存储', nodes: 5, tips: 6, source: `flowchart TD
    subgraph Front[接入层]
      A[API 网关]
    end
    subgraph Service[业务层]
      B[订单服务] & C["行情服务<br/>Streaming API"] & D[风控]
    end
    A -->|请求| B & C & D
    B & C & D -->|写入| E[(事件库)]` },
  { name: '双向同步与异步通知', nodes: 4, tips: 3, source: `flowchart LR
    A[桌面客户端] <-->|同步| B[网关]
    B --> C[(主库)]
    B -.->|变更通知| D[订阅端]` },
  { name: '嵌套服务与独立通道', nodes: 5, tips: 4, source: `flowchart LR
    subgraph Client[客户端]
      A[工作台]
    end
    subgraph Cloud[服务集群]
      B[接入服务]
      subgraph Core[内部服务]
        C[执行引擎]
        D[审计日志]
      end
    end
    A --> B
    B -->|任务| C
    B -->|操作记录| D
    C --> E[(结果库)]` },
  { name: '五路分发与汇合', nodes: 7, tips: 10, source: `flowchart TD
    A[分区调度] --> B[华东] & C[华南] & D[华北] & E[西南] & F[西北]
    B & C & D & E & F --> G[聚合结果]` },
  { name: '多源汇入与并行订阅', nodes: 6, tips: 5, source: `flowchart LR
    A[交易事件] & B[行情快照] & C[系统日志] -->|发布| D[消息总线]
    D -->|消费| E[指标计算] & F[数据归档]` },
  { name: '云端存储拓扑', services: 3, source: `architecture-beta
    group api(cloud)[Cloud]
    service db(database)[Database] in api
    service app(server)[Server] in api
    service disk(disk)[Storage] in api
    db:R -- L:app
    app:R -- L:disk` },
  { name: '跨区复制', services: 4, source: `architecture-beta
    group primary(cloud)[Primary]
    group backup(cloud)[Replica]
    service app(server)[Writer] in primary
    service db(database)[Source] in primary
    service mirror(database)[Mirror] in backup
    service reader(server)[Reader] in backup
    app:B -- T:db
    db:R --> L:mirror
    mirror:T -- B:reader` },
  { name: '跨组异高节点', nodes: 4, tips: 4, source: `flowchart TD
    subgraph Source[编排层]
      A[任务编排]
    end
    subgraph Workers[执行层]
      B[在线执行]
      C["批量执行<br/>定时调度"]
      subgraph Storage[持久层]
        D[结果存储]
      end
    end
    A -->|分配任务| B & C
    B & C --> D` },
  { name: '条件分支与合流', nodes: 5, tips: 5, source: `flowchart TD
    A([提交]) --> B{已缓存?}
    B -->|是| C[读取缓存]
    B -->|否| D[查询数据库]
    C & D --> E([返回])` },
  { name: '重试与退出', nodes: 5, tips: 5, source: `flowchart LR
    A[发送] --> B{成功?}
    B -->|是| C[完成]
    B -->|否| D{还有次数?}
    D -->|重试| A
    D -->|耗尽| E[告警]` },
  { name: '长中文与数字后缀', nodes: 3, tips: 2, source: `flowchart TD
    A[读取行情数据与历史快照版本 20261221] -->|分批推送| B["写入分布式表<br/>batch_size = 1024"]
    B --> C[核对累计写入记录数和校验结果]` },
  { name: '逆向审批', nodes: 4, tips: 3, source: `flowchart RL
    A[申请] --> B{金额超过限额?}
    B -->|超过| C[人工审批]
    B -->|未超过| D[自动通过]` },
  { name: '自下而上汇报', nodes: 4, tips: 3, source: `flowchart BT
    A[监控] & B[巡检] -->|异常| C[告警中心]
    C --> D[值班人员]` },
  { name: '旁路与降级', nodes: 4, tips: 4, source: `flowchart TD
    A[请求] --> B[处理]
    B --> C[校验]
    C --> D[返回]
    A -.->|快速降级| D` },
  { name: '多层分支与嵌套合流', nodes: 7, tips: 7, source: `flowchart TD
    A[导入] --> B{格式有效?}
    B -->|是| C{存在记录?}
    B -->|否| D[拒绝]
    C -->|是| E[更新]
    C -->|否| F[新增]
    E & F --> G[提交]` },
  { name: '并行校验与独立出口', nodes: 6, tips: 6, source: `flowchart LR
    A[接收数据] --> B[校验格式] & C[校验权限]
    B --> D[格式报告]
    C --> E[权限报告]
    D & E --> F[汇总]` },
  { name: '编号与激活', messages: 4, source: `sequenceDiagram
    autonumber
    participant U as 用户
    participant S as 订单服务
    participant D as 数据库
    U->>+S: 提交订单
    S->>+D: 保存明细
    D-->>-S: 返回编号
    S-->>-U: 提交成功` },
  { name: '条件与跨列注释', messages: 3, source: `sequenceDiagram
    actor U as 读者
    participant S as 检索服务
    U->>S: 查询
    Note over U,S: 按当前权限过滤
    alt 有匹配
      S-->>U: 返回列表
    else 无匹配
      S-->>U: 空结果
    end` },
  { name: '循环与自调用', messages: 4, source: `sequenceDiagram
    participant A as 调度器
    participant B as 工作线程
    A->>B: 下发任务
    loop 每个分区
      B->>B: 校验并处理当前批次
      B-->>A: 汇报进度
    end
    B-->>A: 完成` },
  { name: '并发与可选步骤', messages: 5, source: `sequenceDiagram
    participant A as 主服务
    participant B as 缓存
    participant C as 存储
    par 热数据
      A->>B: 查询缓存
      B-->>A: 缓存结果
    and 历史数据
      A->>C: 查询历史
      C-->>A: 历史结果
    end
    opt 需要刷新
      A->>B: 更新
    end` },
  { name: '长消息与多行参与者', messages: 2, source: `sequenceDiagram
    participant A as 数据接入服务<br/>Ingestion
    participant B as 分布式存储引擎<br/>Storage
    A->>B: 提交包含时间戳、分区键及成交金额的批次 20261221
    B-->>A: 确认提交<br/>返回写入行数` },
  { name: '重复请求与侧边注释', messages: 4, source: `sequenceDiagram
    participant A as 客户端
    participant B as 消息队列
    Note left of A: 网络恢复
    A->>B: 请求
    A->>B: 请求
    Note right of B: 按编号去重
    B-->>A: 已接收
    B-->>A: 已接收` },
  { name: '嵌套重试与中止', messages: 3, source: `sequenceDiagram
    participant A as 调度器
    participant B as 服务
    loop 最多三次
      A->>B: 发送请求
      alt 已成功
        B-->>A: 返回结果
      else 超时
        B-->>A: 稍后重试
      end
    end` },
  { name: '跨列异步消息', messages: 5, source: `sequenceDiagram
    participant A as 客户端
    participant B as 事件队列
    participant C as 执行服务
    participant D as 存储
    A-)B: 发布事件
    B-)C: 触发执行
    C->>D: 持久化
    D-->>C: 确认
    C--)A: 直接通知客户端` },
  { name: 'Kubernetes 控制平面', nodes: 8, tips: 11, dependencies: 11, source: `flowchart TB
    subgraph "用户"
        USER["kubectl apply"]
    end

    subgraph "控制平面 (Control Plane)"
        API["API Server<br/>唯一入口 · 认证 · 校验"]
        ETCD["etcd<br/>存储所有资源状态"]
        SCHED["Scheduler<br/>决定 Pod 调度到哪"]
        CM["Controller Manager<br/>运行所有控制器<br/>(ReplicaSet, HPA, Deployment...)"]
        API --> ETCD
        SCHED --> API
        CM --> API
    end

    subgraph "工作节点 (Worker Nodes)"
        KUBELET["kubelet<br/>节点代理 · 管理本机 Pod"]
        CRI["containerd/CRI-O<br/>实际跑容器"]
        PROXY["kube-proxy<br/>Service 负载均衡"]
        KUBELET --> CRI
    end

    USER -->|写入期望状态| API
    API -->|存储| ETCD
    SCHED -->|查询未调度 Pod| API
    SCHED -->|绑定到节点| API
    KUBELET -->|watch Pod 变化| API
    KUBELET -->|启动/停止容器| CRI
    CM -->|持续对比期望vs实际| API` },
  { name: 'Kubernetes 节点加入集群', messages: 5, source: `sequenceDiagram
    participant A as 管理员
    participant C as 控制平面
    participant N as 新节点
    A->>C: kubeadm init（初始化控制平面）
    C-->>A: 生成 join token 和证书
    A->>N: kubeadm join <控制平面地址> --token xxx
    N->>C: kubelet 启动，向 API Server 注册自己
    C-->>N: "你是节点 N 了"
    Note over C: Scheduler 之后可以把 Pod 调度到这台机器` },
  { name: 'NodePort 多对多转发', nodes: 5, tips: 6, source: `flowchart LR
    USER["用户浏览器"] -->|"http://node1:30080"| NODE1["节点 1<br/>kube-proxy:30080"]
    USER -->|"http://node2:30080"| NODE2["节点 2<br/>kube-proxy:30080"]
    NODE1 --> POD1["Pod A (10.0.1.5)"]
    NODE1 --> POD2["Pod B (10.0.1.7)"]
    NODE2 --> POD1
    NODE2 --> POD2` },
  { name: '两路分发到三个目标', nodes: 5, tips: 6, source: `flowchart TB
    A[入口甲] & B[入口乙] --> C[副本一] & D[副本二] & E[副本三]` },
  { name: '带标签的多对多', nodes: 4, tips: 4, source: `flowchart LR
    A[入口甲] -->|首选| C[主站]
    A -->|备用| D[镜像]
    B[入口乙] -->|备用| C
    B -->|首选| D` },
  { name: '服务组与共享存储', nodes: 13, tips: 13, source: `flowchart TB
    User[平台用户] --> Web[Web 前端<br/>React + TypeScript]

    Web -->|WebSocket| DDB
    Web -->|HTTP| AI[Node.js AI 服务]
    Web -->|iframe| Jupyter[JupyterHub]

    subgraph DDB["DolphinDB 核心服务"]
        Auth[facplf<br/>登录认证]
        Basic[facplfBasic<br/>业务管理]
        Run[facplfRun<br/>计算与调度]
        Env[facplfEnv<br/>环境初始化]

        Run --> Basic
        Basic --> Storage
        Run --> Storage
        Env --> Storage

        Storage[(DFS 分布式存储)]
    end

    AI --> LLM[大模型服务]
    AI -->|查询任务| Basic

    Runner[Python Runner] -->|领取任务与回报状态| Basic
    Basic -->|提交容器池任务| Django[Django 管理服务]
    Django --> Pool[Python 容器池]` },
  { name: '常驻进程与任务记录', nodes: 9, tips: 10, source: `flowchart TD
    A[DolphinDB 工作流调度器] --> B[创建 Python 任务]
    B --> C[(py_task_history)]

    subgraph Server["Python 执行服务器"]
        D[Python Runner 常驻进程]
        E[Python 子进程 1<br/>计算因子]
        F[Python 子进程 2<br/>训练模型]
        G[Python 子进程 3<br/>数据清洗]

        D -->|启动| E
        D -->|启动| F
        D -->|启动| G
    end

    D -->|领取任务| C
    D -->|回报任务状态| C

    E --> H[(业务数据库)]
    F --> I[模型文件]
    G --> H` },
  { name: '两组进程访问同一服务器', nodes: 7, tips: 8, source: `flowchart TB
    Web[Web 前端]

    subgraph A["服务器 A：数据库服务器"]
        DDB[DolphinDB]
        DB[(DFS 数据库)]
        DDB --> DB
    end

    subgraph B["服务器 B：Python 计算服务器"]
        R1[Python Runner 1]
        P1[Python 子进程]
        R1 -->|启动| P1
    end

    subgraph C["服务器 C：GPU 服务器"]
        R2[Python Runner 2]
        P2[Python 子进程]
        R2 -->|启动| P2
    end

    Web --> DDB
    R1 -->|领取任务与回报状态| DDB
    R2 -->|领取任务与回报状态| DDB
    P1 -->|读写数据| DDB
    P2 -->|读写数据| DDB` },
  { name: '跨组调用与返回', nodes: 8, tips: 10, source: `flowchart TB
    subgraph DDB["DolphinDB 服务器"]
        A[工作流调度器]
        B[facplf_create_py_task]
        C[(py_task_history 分布式表)]
        D[facplf_request_python_task]
        E[facplf_update_python_task_status]

        A --> B
        B -->|写入待执行任务| C
        D -->|查询并领取任务| C
        E -->|追加任务状态| C
    end

    subgraph Python["Python 服务器"]
        F[Python Runner 常驻进程]
        G[定时调度器]
        H[Python 子进程]

        G -->|默认每2秒| F
        F -->|启动| H
        H -->|返回执行结果| F
    end

    F -->|请求任务| D
    D -->|返回 task_id| F
    F -->|回报执行状态| E` },
  { name: '并行发起与定向返回', nodes: 9, tips: 9, source: `flowchart TB
    U[用户创建Python任务] --> W[Web页面选择启动器2]
    W --> D[DolphinDB创建任务]
    D --> T[(py_task_history<br/>runnerId = 2)]

    B[服务器B<br/>Runner 1] -->|轮询| Q{DDB匹配Runner身份}
    C[服务器C<br/>Runner 2] -->|轮询| Q
    E[服务器D<br/>Runner 3] -->|轮询| Q

    Q -->|查询| T
    Q -->|仅返回给Runner 2| C
    C --> P[执行Python脚本]` },
  { name: '批次通过量', source: `xychart-beta
 x-axis ["第一批", "第二批", "第三批"]
 y-axis "通过量（条）" 0 --> 250
 bar [190, 230, 150]` },
  { name: '复核比例', source: `pie showData
 "通过" : 570
 "待复核" : 30` },
  { name: '每周处理量', source: `xychart
    title "每周处理量"
    x-axis [W1, W2, W3, W4, W5, W6]
    y-axis "工单数（件）" 0 --> 100
    line "A 组" [24, 33, 40, 55, 67, 86]
    line "B 组" [20, 26, 31, 33, 42, 48]` },
  { name: '折线图', source: `xychart-beta
 title "两组趋势"
 x-axis [1月,2月,3月,4月,5月,6月]
 y-axis "数值" 0 --> 100
 line [20,32,45,58,72,85]
 line [80,68,55,43,30,18]` },
  { name: '横向条形图', source: `xychart horizontal
 x-axis ["上海", "成都", "北京"]
 bar [3, 4, 7]` },
  { name: '柱线组合', source: `xychart-beta
 x-axis [A,B,C,D,E,F,G]
 bar [10,50,25,70,38,45,75]
 line [40,30,45,50,38,78,82]` },
  { name: '甘特图', source: `gantt
 title 交付计划
 dateFormat YYYY-MM-DD
 todayMarker off
 section 开发
 方案 :done,a,2026-03-01,4d
 实现 :active,b,after a,6d
 section 测试
 验收 :c,after b,4d` },
  { name: '用户旅程', source: `journey
 title 购物体验
 section 下单
 选择商品: 5: 用户
 确认订单: 3: 用户, 商家
 section 发货
 物流配送: 4: 商家` },
  { name: '时间线', source: `timeline
 title 版本发布
 2024 : 原型
 2025 : 测试 : 上线
 2026 : 推广` },
  { name: '象限图', source: `quadrantChart
 title Priority
 x-axis Low --> High
 y-axis Easy --> Hard
 Alpha: [0.3,0.6]
 Beta: [0.7,0.3]` },
  { name: '雷达图', source: `radar-beta
 axis a["速度"], b["质量"], c["成本"], d["体验"]
 curve x["甲"]{3,4,2,5}
 curve y["乙"]{5,2,3,4}` },
  { name: '桑基图', source: `sankey-beta
Input,Service,30
Input,Cache,20
Service,Store,30` },
  { name: '矩形树图', source: `treemap-beta
 "资源"
  "计算": 60
  "存储": 30
  "网络": 10` },
  { name: '思维导图', source: `mindmap
 root((项目))
  计划
   方案
   预算
  执行
   交付
   测试` },
  { name: '状态图', source: `stateDiagram-v2
 [*] --> Ready
 Ready --> Running: 启动
 Running --> Done: 完成
 Done --> [*]` },
  { name: '类图', source: `classDiagram
 class Product {
 +String name
 +getPrice()
 }
 Order "1" --> "*" Product : includes` },
  { name: '实体关系图', source: `erDiagram
 CUSTOMER ||--o{ ORDER : creates
 ORDER ||--|{ ITEM : includes` },
  { name: 'Git分支', source: `gitGraph
 commit
 branch feature
 checkout feature
 commit
 checkout main
 merge feature` },
  { name: '看板', source: `kanban
 todo[待办]
  a[设计]
 doing[进行中]
  b[开发]
 done[完成]
  c[需求]` },
  { name: '块图', source: `block-beta
 columns 3
 a["入口"] space b["服务"]
 a --> b` },
  { name: '报文', source: `packet-beta
 0-7: "Header"
 8-31: "Payload"` },
  { name: '需求图', source: `requirementDiagram
 requirement R1 {
 id: 1
 text: Loading
 risk: low
 verifymethod: test
 }
 element Service {
 type: backend
 }
 Service - satisfies -> R1` },
  { name: 'C4上下文', source: `C4Context
 Person(user, "用户")
 System(api, "系统")
 Rel(user, api, "使用")` },
  { name: '目录树', source: `treeView-beta
 "项目"
  "文档"
  "代码"` },
  { name: '鱼骨图', source: `ishikawa-beta
 交付延期
  人员
   培训
  设备
   故障` },
  { name: '泳道图', source: `swimlane-beta
 subgraph a[用户]
 A[提交]
 end
 subgraph b[系统]
 B[接收]
 end
 A --> B` },
  { name: 'Agent流程', source: `agentflow-beta LR
 A[入口] --> B[处理] --> C[结束]` },
  { name: '韦恩图', source: `venn-beta
 set A: 12
 set B: 10
 union A,B: 4` },
  { name: '事件建模', source: `eventmodeling
 tf 1 cmd Create
 tf 2 evt Created` },
  { name: '用例图', source: `usecase-beta
 actor User
 User --> Checkout` },
  { name: 'Wardley地图', source: `wardley-beta
 anchor User [0.95, 0.5]
 component Service [0.5, 0.6]
 User -> Service` },
  { name: 'Cynefin决策框架', source: `cynefin-beta
 clear
 "Document"
 complex
 "Explore"` },
  { name: '语法图', source: `railroad-beta
 query = choice(terminal("read"),terminal("write"));` },
  { name: 'EBNF语法图', source: `railroad-ebnf-beta
 query = "read" | "write";` },
  { name: 'ABNF语法图', source: `railroad-abnf-beta
 query = "read" / "write";` },
  { name: 'PEG语法图', source: `railroad-peg-beta
 query <- "read" / "write";` },
  { name: 'ELK流程', source: `flowchart-elk LR
 A[开始] --> B[结束]` },
  ...parallelFlows,
  ...routingStress,
  {name:'并发锁定与超时补偿', messages:11, source:`sequenceDiagram
 participant U as 买家
 participant A as 订单服务
 participant S as 库存
 participant P as 支付
 participant L as 审计
 U->>A: 提交订单
 par 锁库存
 A->>S: 预留
 S-->>A: 有效期
 and 预授权
 A->>P: 申请冻结
 P-->>A: 受理
 end
 alt 超时
 A->>S: 释放
 A->>P: 解冻
 else 已支付
 P-->>A: 扣款成功
 A->>S: 扣减
 end
 A-)L: 异步存档
 A-->>U: 订单状态`},
  {name:'集群与同级数据节点', nodes:9, tips:8, undirected:2, source:nestedCluster},
  {name:'嵌套工作流与批处理线程池', nodes:13, tips:14, source:workerPools},
] as const;
