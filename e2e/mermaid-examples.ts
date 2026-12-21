// Keep diagrams small enough to diagnose from one screenshot. Counts refer to
// rendered arrows (including shared inlets), not the number of source edges.
export const diagramExamples = [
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
  { name: '跨层调用与共享存储', nodes: 5, tips: 4, source: `flowchart TD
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
  { name: '五路分发与汇合', nodes: 7, tips: 6, source: `flowchart TD
    A[分区调度] --> B[华东] & C[华南] & D[华北] & E[西南] & F[西北]
    B & C & D & E & F --> G[聚合结果]` },
  { name: '多源汇入与并行订阅', nodes: 6, tips: 3, source: `flowchart LR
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
  { name: '跨组异高节点', nodes: 4, tips: 3, fork: [0, 1], source: `flowchart TD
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
  { name: '条件分支与合流', nodes: 5, tips: 4, source: `flowchart TD
    A([提交]) --> B{已缓存?}
    B -->|是| C[读取缓存]
    B -->|否| D[查询数据库]
    C & D --> E([返回])` },
  { name: '重试与退出', fork: [1, 2], nodes: 5, tips: 5, source: `flowchart LR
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
  { name: '自下而上汇报', nodes: 4, tips: 2, source: `flowchart BT
    A[监控] & B[巡检] -->|异常| C[告警中心]
    C --> D[值班人员]` },
  { name: '旁路与降级', nodes: 4, tips: 4, source: `flowchart TD
    A[请求] --> B[处理]
    B --> C[校验]
    C --> D[返回]
    A -.->|快速降级| D` },
  { name: '多层分支与嵌套合流', nodes: 7, tips: 6, source: `flowchart TD
    A[导入] --> B{格式有效?}
    B -->|是| C{存在记录?}
    B -->|否| D[拒绝]
    C -->|是| E[更新]
    C -->|否| F[新增]
    E & F --> G[提交]` },
  { name: '并行校验与独立出口', nodes: 6, tips: 5, source: `flowchart LR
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
  { name: 'Kubernetes 控制平面', nodes: 8, tips: 3, dependencies: 6, source: `flowchart TB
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
  { name: '服务组与共享存储', nodes: 13, tips: 11, source: `flowchart TB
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
  { name: '常驻进程与任务记录', nodes: 9, tips: 9, source: `flowchart TD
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
  { name: '跨组调用与返回', nodes: 8, tips: 8, source: `flowchart TB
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
] as const;
