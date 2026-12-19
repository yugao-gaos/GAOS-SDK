# AI 决策下沉到 SDK：设计方案（草案）

状态：方案，未动代码。已定：新开 `./decision` 子路径。其余等 Yu 确认后再开工。
日期：2026-12-19
对照代码：GAOS-SDK `main` 53ab944；beastforge `main` d38e3ca。

## 0. 一句话结论

把 AI 拆成三件可以分开接的东西：**出方案（游戏自己写）→ 选择器（SDK 给规则版和模型版，游戏也能自带）→ 说话/旁白（挂在同一套推理和语音提供方上）**。
beastforge 其实已经是这个结构：`talkOptions` / `choiceOptions` 出候选、第一个是规则自己的选择、模型只能在候选里挑一个并说一句话、失败就用第一个。SDK 要做的是把这套“候选 + 挑选 + 退回”的接口和默认选择器做成通用的，而不是再造一个新的“控制器”。

## 1. 代码里已经有什么（核对结果）

### SDK（GAOS-SDK）

| 已有 | 位置 | 跟本方案的关系 |
|---|---|---|
| `ControlSource` / `ControlSourceRegistry`：按座位或角色绑定一个决策来源，换绑时取消旧的在途决策、丢弃过期结果 | `src/control.ts`（`./control` 子路径） | 就是“每个座位一个控制者、运行时可切换”的那一层，**不用新造**。新的选择流水线做成一个 `ControlSource` 接进去。 |
| `fromBehaviorTree` / `fromHumanInput` / `fromAgentDriver` | `src/control.ts` | 已有三种来源。缺一个“候选 + 选择器”来源。 |
| `AgentDriver` + 带密钥的 OpenAI 兼容 / Anthropic 驱动 | `src/agent/driver.ts`、`src/agent/keyed.ts` | 这是“模型直接从全部合法动作里选”的路子（评测用）。跟 `ExperienceReasoningProvider` 是两套模型抽象，有重复。 |
| `ExperienceReasoningProvider`、语音合成/识别提供方、按顺序排列的提供方配置 | `src/experience-providers.ts` | SDK 明确写了“不自动换下一个提供方，由宿主按顺序调用”。模型选择器、聊天、旁白都应该走这层。 |
| `RoomAgentRegistry` / `RoomAgentRuntime`（引导、角色、裁判；说话 + 可选一个动作提议） | `src/room-agent*.ts` | 聊天回复和 GM 旁白的归宿。它只提议动作，不直接改状态。 |
| `SeatControlLedger`（人 / agent / 服务 换座的可审计记录） | `src/seat-control.ts` | 换控制者时记账用，不变。 |

### beastforge

| 现在的做法 | 位置 | 拆成三件后 |
|---|---|---|
| `chooseAI(state, seat, policy)`：按阶段的手写规则；规划阶段走 `planHunterProgram` 有界搜索（分支定界，`PLAN_SEARCH_BUDGET=6000`） | `prototype/src/game.ts` 14837 起 | 规则出方案 + 规则自己的默认选择 |
| 4 种同伴策略 `chooseAI-v1 / tempo-v1 / formation-v1 / careful-v1` | `game.ts` 11984；文案在 `platform/companion-style.js` | 本质是**打分权重**：formation 把站位权重从 1 调到 1.6，tempo 把“起手慢”的扣分从 0.16 调到 0.55，careful 改风险抽取的止损线 |
| `talkOptions`：规划阶段的候选（自己的最优在前，加搜索里打过分的其它方案，按说法去重，最多 4 个） | `game.ts` 14758 | 出方案 |
| `choiceOptions`：瞄准 / 格挡 / 风险抽取时的候选（自己的在前，最多 5 个），每个带一句人话说明 | `game.ts` 14787 | 出方案 |
| `talkChoice` / `choiceTalk`：把候选发给开发服务器，DeepSeek 选一个并说一句；超时 6 秒；任何失败用第一个 | `prototype/src/table-talk.ts`、`prototype/tools/table-talk.ts` | 模型选择器 + 说话 |
| `tableReplies`：已锁定的 AI 队友和主持人回应玩家说的话（最多两句） | 同上 | 聊天（不是决策） |
| `narrate` → `/api/gm-story` → OpenRouter `gpt-5.4`，没有密钥时走本地 Ollama `qwen3.5:9b` | `prototype/src/gm-narration.ts`、`prototype/tools/narrate.ts` | 旁白（不是决策） |
| `speakGM`：先放预录音频，否则 ElevenLabs，再不行浏览器朗读 | `prototype/src/gm-voice.ts`、`tools/eleven-voice.ts` | 语音提供方 + 退回链 |
| 托管房间 `room/core.ts` 的 `advance()`：轮到 AI 座位时直接 `chooseAI(..., companionPolicies[seat])`，结果作为普通命令提交（`submissionId: "ai:"+revision`） | `room/core.ts` 140 起 | 换成绑定的 `ControlSource`；托管房间目前没有聊天和模型 |
| 贡献值账本：结算后按 provider / effect / beneficiary / stage / metric 记账（如 `stagger`、`shield-supplied`、`block-downs-prevented`） | `prototype/src/game/contributions.ts`、`tools/contribution-report.mjs` | 回看式的评估，见第 5 节 |
| 角色影响（Shapley）：对 2^4 种在场座位组合各跑同一批种子的整局，算每个座位对胜率的边际贡献 | `prototype/tools/role-impact.mjs` | 离线调权重，见第 5 节 |

## 2. SDK 接口草图

已定（Yu，2026-12-19）：新开子路径 `@yugao-gaos/gaos-sdk/decision`，不并进 `./control`。`./control` 只通过 `fromDecisionPipeline` 接入。

```ts
import type { SubmittedAction } from './engine/contracts.js';
import type { ControlSubject, ControlSource } from './control.js';
import type { ExperienceReasoningProvider } from './experience-providers.js';

/** 一次需要做的决定。observation 只放这个座位能看到的东西。 */
export interface DecisionRequest<TObservation = unknown> {
  subject: ControlSubject;
  /** 游戏自定的种类，如 'plan' | 'target' | 'block' | 'risk'。 */
  kind: string;
  /** 给人和模型看的一句话：“选择这张牌打哪里”。 */
  ask?: string;
  observation: TObservation;
  legalActions: readonly SubmittedAction[];
  tick: number;
  transitionRevision?: number;
  /** 可选的对话背景（桌上说过的话、人设），模型选择器用。 */
  talk?: { speaker: string; persona?: string; table?: string; spoke?: string };
  signal?: AbortSignal;
}

/** 一个候选方案。action 必须是合法动作之一。 */
export interface DecisionCandidate<TAction = SubmittedAction> {
  id: string;
  action: TAction;
  /** 人话说明，也是发给模型的全部内容，所以它就是信息边界。 */
  summary: string;
  /** 出方案那一侧自己的总分（可选）。 */
  score?: number;
  /** 按指标拆开的预估值，指标名跟贡献值账本共用（见第 5 节）。总分只是它们的加权和。 */
  estimates?: Readonly<Record<string, number>>;
  /** 方案里的每一步在干什么。发给模型时必带，模型靠它判断规则打分合不合心意。 */
  steps?: readonly DecisionStep[];
  tags?: readonly string[];
}

/** 方案中的一步，例如一张牌、一次移动、一次格挡。 */
export interface DecisionStep {
  /** 简短名字：“长枪突刺” */
  label: string;
  /** 这一步做什么：“从两格外刺向尾巴，起手 2，硬直 +3” */
  detail: string;
  /** 这一步单独的指标预估（可选），各步加起来应等于候选的 estimates。 */
  estimates?: Readonly<Record<string, number>>;
}

/** 第 1 件：出方案。每个游戏自己写。约定：第 0 个是规则自己的首选。 */
export interface CandidateGenerator<TObservation = unknown> {
  readonly id: string;
  generate(request: DecisionRequest<TObservation>):
    readonly DecisionCandidate[] | Promise<readonly DecisionCandidate[]>;
}

export interface DecisionSelection {
  candidateId: string;
  /** 可选：选的人顺便说的一句话。 */
  line?: string;
  selectorId: string;
  usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number };
}

/** 第 2、3 件：选择器。SDK 给默认的，游戏也能自己实现这个接口。 */
export interface CandidateSelector<TObservation = unknown> {
  readonly id: string;
  readonly kind: 'rule' | 'model' | 'custom';
  select(
    request: DecisionRequest<TObservation>,
    candidates: readonly DecisionCandidate[],
  ): DecisionSelection | null | Promise<DecisionSelection | null>;
}

// ---- SDK 自带的规则选择器（都必须是确定性的） ----
export function firstCandidate(): CandidateSelector;          // 用出方案那边的首选
export function highestScore(): CandidateSelector;            // 按 score，平局按顺序
export function weightedEstimates(profile: {
  id: string;
  weights: Readonly<Record<string, number>>;                 // 指标 → 权重
}): CandidateSelector;                                         // 按 Σ 权重×预估 打分
export function seededPick(options: {                          // 想要“性格随机”时用，种子来自对局
  seed: (request: DecisionRequest) => number; temperature: number;
}): CandidateSelector;

// ---- SDK 自带的模型选择器 ----
export function modelSelector(options: {
  id: string;
  provider: ExperienceReasoningProvider;          // 或按配置顺序排好的多个
  direction: string;                              // 游戏写的系统提示（规则、语气）
  maxOutputTokens?: number;                       // 默认 120
  timeoutMs: number;                              // 总时限，含一次空回答重试
  allowLine?: boolean;                            // 是否允许顺便说一句
  maxLineLength?: number;                         // 默认 160
  /** 什么时候才值得问模型；游戏决定。比如“候选只有 1 个”或“这局没人说过话”就不问。 */
  shouldAsk?: (request: DecisionRequest, candidates: readonly DecisionCandidate[]) => boolean;
  /** 给模型看的规则分：用哪个规则选择器给每个候选打分（见 2.1）。 */
  ranker?: RankingSelector;
  /** 护栏，见 2.1。 */
  topN?: number;
  maxScoreGap?: number;
}): CandidateSelector;

/** 能给每个候选打分的规则选择器。weightedEstimates / highestScore 都实现它。 */
export interface RankingSelector<TObservation = unknown> extends CandidateSelector<TObservation> {
  rank(
    request: DecisionRequest<TObservation>,
    candidates: readonly DecisionCandidate[],
  ): readonly { candidateId: string; score: number }[];
}

// ---- 组合层：把三件串起来，游戏决定怎么串 ----
export function selectInOrder(
  selectors: readonly CandidateSelector[],          // 例：[模型, 按权重, 首选]
  options?: { onFallback?: (from: string, reason: 'null' | 'error' | 'timeout' | 'invalid') => void },
): CandidateSelector;

export function decide<TObservation>(
  generator: CandidateGenerator<TObservation>,
  selector: CandidateSelector<TObservation>,
  request: DecisionRequest<TObservation>,
): Promise<{ action: SubmittedAction; selection: DecisionSelection; candidates: readonly DecisionCandidate[] } | null>;

/** 接进已有的座位绑定表：一个座位绑一条“出方案 + 选择器”。 */
export function fromDecisionPipeline<TObservation>(
  id: string,
  generator: CandidateGenerator<TObservation>,
  selector: CandidateSelector<TObservation>,
): ControlSource<TObservation>;
```

SDK 在 `decide` 里统一做的检查：

1. 候选的 `action` 必须在 `legalActions` 里（用已有的 `agentActionKey` 比较），不合法的候选直接丢掉。
2. 选择结果必须指向一个存在的候选 id；指向不存在的、超时、报错、返回 null，都按 `selectInOrder` 往下一个选择器走。
3. 链的最后一个建议总是 `firstCandidate()`，保证有结果。
4. 模型只返回“第几个 + 一句话”，永远不让模型自己写动作。

### 2.1 交给模型时，模型怎么选

模型**只在规则生成的候选里选**，但怎么选是它自己判断，不是照抄规则选择器的结果。

给模型的东西：

1. 候选列表，按规则选择器的排名排好。每个候选带：
   - 人话说明（`summary`）；
   - **每一步在干什么**（`steps`，例如每张牌打哪里、起手多少、带来多少硬直）；
   - **总分和按指标拆开的分**（`estimates`，例如硬直 +3、护盾 +2、站位 −0.6），以及规则选择器给的权重，让模型看得出总分是怎么来的；
   总分由 `ranker` 算，可以是 `weightedEstimates` 的加权分，也可以是生成器自己的 `score`。只给总分不够：模型要看到每一步和每一项，才能判断规则打分合不合它的心意（比如规则很看重硬直，但队友刚说了要先保人）。
2. 这个座位的人设和策略风格（例如“快攻型：喜欢先手”）；
3. 剧情和桌面上下文（这局说过的话、队友已经锁定了什么、GM 刚讲了什么）。

模型可以为了角色或剧情原因选一个分数低一点的方案（比如队友喊了“帮我打尾巴”，它就去打尾巴），但永远不能自己写一个候选以外的动作。

护栏是可选的接口，**默认全部不开、没有任何限制**；游戏想要时再加：

- `topN`：只把规则排名前 N 个给模型，比如 3；
- `maxScoreGap`：模型选的方案比规则首选低出这个差距以上，就不采纳，改用规则首选；
- 模型报错、超时、返回不合法的序号：按 `selectInOrder` 退回下一个选择器（通常是规则选择器）；
- `shouldAsk`：根本不问模型的情况。

（模型报错、超时、返回不合法序号时退回规则选择器，这一条不算护栏，始终生效，否则就没有结果。）

**跟现在 beastforge 的差别：** 现在发给模型的只有一行说明（`planSummary`：牌名链 + 第一张牌的起手 + 总硬直 + 留着的反应牌），排好序，再加一句“除非有明确理由，否则保持第 1 个”。**没有分数，也没有逐步拆分。** 要做到上面那样，生成器得给每张牌单独出一步（打哪里、起手、硬直、伤害、位移），并把搜索里加在一起的几项分开返回（见第 5 节“对不上”第 2 条）。分数发给模型前最好附一句每个指标是什么意思和权重，原始数字本身模型不一定读得懂。

回放和记录：选中的 `candidateId` 和选择器 id 写进注释记录（见第 6 节），回放只认被接受的命令。

### 选择器可以由游戏自带

`CandidateSelector` 是公开接口。游戏可以：

- 完全不用 SDK 的选择器，自己写一个（例如 beastforge 想在格挡时“优先救血最少的队友”）；
- 用 SDK 的 `weightedEstimates`，只提供权重表；
- 把自己的选择器和 SDK 的模型选择器放进同一个 `selectInOrder` 链里。

SDK 只规定接口和链的退回规则，不规定选法。

## 3. 说话、聊天和旁白怎么挂

这三样不是“决策”，不改对局状态，所以不进选择器，统一走推理和语音提供方：

| 能力 | 归到 SDK 的哪里 | 游戏留什么 |
|---|---|---|
| AI 选方案时顺便说的一句（`talkChoice`、`choiceTalk`） | `modelSelector` 的 `line` | 人设、语气提示、句子怎么落到对局里（beastforge 是 `table-talk` 命令 / 提交里的 `note`） |
| 玩家说话后的队友和主持人回应（`tableReplies`） | `RoomAgentDriver.respond`，每个 AI 队友是 `character`，主持人是 `referee`；观察值用 `hostFacts` 这种公开信息 | 回应者名单、人设、提示词、“已锁定的才能回应”这条规则 |
| GM 旁白（`narrate`） | `RoomAgentDriver`（`guide` 角色）或一个简单的 `generateText(profile, request)` 帮手，走推理提供方配置 | 旁白提示词、什么时候讲、讲什么事实 |
| GM 语音（`speakGM`） | `ExperienceSpeechSynthesisProvider` + 配置顺序（ElevenLabs → 其它） | 预录片段、浏览器朗读这条最后退路（它不是 PCM，留在客户端） |

关键点：**一个推理提供方配置供三处共用**。比如配置 `beastforge-dev`：推理 `['openrouter-deepseek-flash', 'ollama-qwen']`，语音合成 `['elevenlabs', 'browser']`。现在 beastforge 是三个地方各自写 `fetch`（table-talk 用 DeepSeek，旁白用 gpt-5.4 或本地 qwen，语音用 ElevenLabs），各自处理超时和退回。

建议 SDK 补两个现成的提供方：OpenAI 兼容（覆盖 OpenRouter）和 Ollama。现有 `agent/keyed.ts` 里的 HTTP 驱动可以改成基于这两个提供方，去掉重复。

## 4. beastforge 怎么对上

### 规划阶段（出牌程序）

- 出方案：`talkOptions` 改成 `CandidateGenerator`，每个候选带 `summary`（已有 `planSummary`）、`score`（搜索里的分）和 `estimates`（见第 5 节）。
- 选择器链：开了桌面聊天 → `[modelSelector, firstCandidate]`；没开 → `[firstCandidate]`。
- 跟现在行为一致：模型挑 + 说一句；失败用自己的首选。

### 瞄准 / 格挡 / 风险

- 出方案：`choiceOptions` 改成 `CandidateGenerator`（候选只有 1 个时直接返回，不问模型）。
- `shouldAsk`：只有“这局玩家说过话”才问模型（现在是 `talkActive() && playerTalked()`）。

### 其余阶段

`chooseAI` 里每个阶段的规则（斧头改向、炮台重瞄、德鲁伊、弓……）都是“生成 + 立刻选第一个”。第一步**不拆它们**：整个 `chooseAI` 包成一个只出 1 个候选的生成器。以后某个阶段想让模型或别的选择器参与，再把那个阶段改成出多个候选。

### 4 种同伴策略

现在的策略不是“选择器”，是**搜索里的打分权重**，而且搜索用分支定界剪枝（`bound<bestScore`，`game.ts` 12578）。所以：

- **不能**简单地“用均衡策略出 4 个候选，再用 tempo 权重重排”来代替 tempo-v1：剪掉的分支不一样，最优方案可能根本不在均衡策略的候选里。
- 第一步：策略留在出方案那一侧，作为生成器的参数（`generator(policy)`），选择器链不变。
- 第二步（可选）：让每个候选带上拆开的分项（站位、起手、硬直、护盾……），再加一个按权重重排的 `weightedEstimates`。这样“性格”可以一部分放到选择器里，但要先用回放对比两种做法的胜率。

**顺带发现的问题：** `talkOptions` 写死用 `chooseAI-v1`。开了桌面聊天的 tempo / formation 同伴，候选和首选都按均衡策略算，跟它标的风格不一致。改成生成器时应把座位的策略传进去。

### 托管房间（`room/core.ts`）

- `advance()` 里的 `chooseAI(...)` 换成 `ControlSourceRegistry.decide({ subject: { kind: 'seat', seat }, ... })`，每个 AI 座位绑一条 `fromDecisionPipeline(...)`。
- 托管房间先只用规则选择器。模型选择需要服务器上的密钥和费用上限，见第 6 节。

### 4.1 第一个实际用例：慢角色的“预判还是等窗口”

（Yu，2026-12-19：“等 decision 那边做好了，我们就用这套方案做。”这是 `./decision` 合并后第一个要做的用例。）

**问题。** 慢角色（例如锤子，速度 3）在 Boss（速度 2）之后行动。它按 Boss 现在的位置规划，等轮到它出手时 Boss 的部位已经移走，于是打空。

**想要的行为。** 慢角色先问队友：“你们能不能开个窗口？”（硬直、破部位，或任何能让目标留在原地的效果）。

- 能开：按原计划打，Boss 会停在原地；
- 开不了：改用“按 Boss 公开意图预判部位位置”的方案，打 Boss 移动之后的位置。

**拆成 decision 的三件：**

1. **出方案（beastforge 自己写）**：同一次规划出两类候选，用 `tags` 标出各自的前提：
   - `assumes:window`：按当前位置打（就是现在的方案），`steps` 里写明“需要队友在我出手前让它停住”；
   - `predicts:move`：按 Boss 公开意图（`publicIntents`，只用公开信息）推算部位在它行动后的位置，再按那个位置规划。
   两类都带 `estimates`。`assumes:window` 的预估要分两种情况：有窗口时的值，以及没窗口时的值（通常接近 0，因为会打空）。
2. **队友协调（询问）**：这是选择之前的一步，不是选择器本身。
   - 慢角色先发一句桌面聊天（现在的 `table-talk` 命令就能承载），例如“我出手慢，谁能在 Boss 动之前把它定住？”。
   - AI 队友按规则回答：看自己已锁定或首选方案里，能不能在 Boss 行动前让硬直达到阈值或破掉相关部位。这个判断能从队友候选的 `estimates` 和 `steps` 算出来，不需要模型。
   - 人类队友用聊天回答；有模型时由模型读懂，没有模型时只认按钮式的明确回答（例如“我来开窗口”这类固定选项）。
   - 结果整理成一条结构化事实放进 `DecisionRequest`，例如 `window: 'promised' | 'refused' | 'unknown'`，再加上谁答应的。建议把它放进 `observation` 或 `talk.table`，第一版不为此改 SDK 类型。
3. **选择器**：
   - 规则选择器（游戏自带，按 2 节的接口写）：`window === 'promised'` 选 `assumes:window` 里分最高的，否则选 `predicts:move` 里分最高的；`unknown` 时按“没窗口”的预估算，宁可保守。
   - 模型选择器（可选）：看到两类候选的每一步、两种情况的预估，以及桌上说过的话，自己判断。例如队友说“我尽量”时，模型可以按角色性格决定赌不赌。

**时间顺序。** 规划阶段已有“玩家说话后 AI 重新规划”（`unready` 后再出方案），所以流程可以是：慢角色先提问 → 等队友锁定或回答（加一个时限）→ 再做这次决定。时限到了还没回答就按 `unknown` 处理。

**要先确认的事实（开工时核对）：**

- 速度和出手顺序在规则里怎么算（`speedByKit`、`flowStartup`、`hunterStartup`），确认“晚于 Boss 行动”的判断用哪个值；
- Boss 公开意图能不能推出部位移动后的格子（移动类意图的方向和距离是不是公开的）；
- 硬直和破部位在什么时间点生效，能不能真的在 Boss 移动前把它定住（`expectedWindow`、`staggerWindow` 的现有逻辑）。

**验收。** 用同一批种子回放对比：慢角色打空的次数下降；队友答应开窗口时，慢角色保持原计划的比例；以及整体胜率不下降（用贡献值报告和角色影响工具看）。

## 5. 跟贡献值、评估体系的关系

结论：**指标可以共用，但“贡献值”不能直接当选择依据；选择器用“预估值”，贡献值和 Shapley 用来离线校准和调权重。** 下面是核对代码后的细节。

### 能对上的

- 贡献值账本已经有一套指标名（`stagger`、`shield-supplied`、`shield-spent`、`block-downs-prevented`、`block-saves-followed-by-action`、`sanity-funded`、`stagger-used-for-interrupt` 等），还有阶段（provided → delivered → applied → realized → spent）。
- 规划搜索的打分里本来就有几项对应：硬直（`flowStagger`）、护盾增量、站位、起手快慢、伤害价值。
- 所以可以定义一份**游戏的指标表**，SDK 里只放结构：

```ts
export interface MetricDefinition {
  id: string;                 // 'stagger' | 'shield-supplied' | ...
  label: string;
  unit?: string;
  higherIsBetter: boolean;
}
export interface MetricSet {
  id: string;                 // 'beastforge-combat-v1'
  version: string;
  metrics: readonly MetricDefinition[];
}
```

贡献值账本（回看：实际发生了多少）和候选的 `estimates`（往前看：这个方案预计带来多少）用同一份 `MetricSet`。选择器的权重表也按这份指标名写。正在搬进 SDK 的贡献值和角色影响，应该引用这份 `MetricSet`，而不是各写一套名字。

### 对不上、要注意的

1. **贡献值是结算后才有的。** 一个出牌方案提交的那一刻账本里什么都没有，要等这一轮执行、野兽行动、队友出牌之后才“实现”，还跟随机抽取有关。用 `dispatchWithContributions` 去“试走一步”算不出规划阶段的贡献值。所以选择器只能用预估，不能用账本。
2. **预估值现在是一个总分。** `planHunterProgram` 里各项是直接加在一起的，没有按指标拆开返回。要让 `weightedEstimates` 能用，生成器得改成按项返回（工作量见第 7 节第 6 步）。
3. **有些账本指标没法预估。** 比如 `block-saves-followed-by-action` 取决于被救的队友后面有没有行动。这种只能离线看，不进权重表。
4. **Shapley 角色影响太慢，不能在线用。** 它要对 16 种在场座位组合各跑同一批种子的整局，衡量的是“这个座位在不在场”，不是“这一步选哪个”。用法是离线：换一套权重 → 跑一批回放 → 看贡献值账本和 Shapley 的变化 → 决定留不留这套权重。
5. **校准。** 有了账本，可以拿“选的时候预估了多少”对比“实际实现了多少”，看哪个指标的预估一直偏。这一步建议在第 6 步之后再做。

## 6. 风险

### 确定性和回放

- 现在 AI 的决定是作为普通命令提交的（托管房间里 `submissionId: "ai:"+revision`），回放只重放命令，不重算 AI。所以模型选择不确定**不会**破坏回放和校验。保持这一点：选择器的结果只以“被接受的命令”进入回放。
- 每次决定另记一条不参与校验的注释：选中的 `candidateId`、选择器 id、候选列表的摘要、规则首选是哪个、是否退回和原因、花费。这样事后能查“模型偏离了规则几次、偏离后结果怎样”，也能拿来调 `maxScoreGap`。不要把它放进状态摘要。
- 规则选择器必须是确定性的：不能用 `Math.random`，要随机就用对局种子（`seededPick`）。
- 生成器也要确定。`talkOptions` 现在靠模块级变量 `planShortlist` 收集候选，在 Worker 里没问题，搬到服务器上多房间并发时要改成局部变量。

### 超时和卡顿

- 现在：table-talk 客户端 6 秒、服务器 5 秒内最多两次；旁白 26 秒；语音 32 秒。
- 托管房间的 `advance()` 在一条串行队列（`inTurn`）里跑。如果在队列里等模型，整桌都会卡。建议：在队列外计算决定，带上算的时候的 `transitionRevision`，提交时如果状态已经变了就丢弃重算。`ControlSourceRegistry` 已经会丢弃换绑后的过期结果，但不检查状态版本，这条要在 `decide` 里补。
- 每个选择器有自己的时限，链有总时限；超时立刻用下一个，不重试到底。

### 费用

- DeepSeek V4.1 Flash 很便宜（代码注释里记的是每百万 token 输入约 0.05 美元、输出约 0.48 美元，2026-12-17），一次挑选大约几百 token。旁白用的 gpt-5.4 贵得多。
- `DecisionSelection.usage` 把每次花费带回来，SDK 提供按房间 / 按局的上限计数（到上限后模型选择器直接返回 null，退回规则）。
- `shouldAsk` 是省钱的主要手段：候选只有 1 个、或者对话没变化时不问。

### 安全和信息边界

- 模型输出是不可信输入，只接受“合法候选的序号 + 限长的一句话”。玩家在聊天里写的话可能想引导模型，但最坏也只是选了另一个合法方案或说了一句怪话。
- 候选的 `summary` 就是模型能看到的全部对局信息，所以它不能包含这个座位不该知道的东西（比如睡着的南瓜头）。这条责任在出方案那一侧，文档里要写明。
- 密钥只在服务器侧。现在 beastforge 是放在 Vite 开发服务器里，托管房间要上模型需要一个服务器端的代理（Worker 或 Durable Object 里）。

## 7. 迁移步骤（粗估）

| 步 | 内容 | 仓库 | 大小 |
|---|---|---|---|
| 1 | `decision` 子路径：类型、`firstCandidate` / `highestScore` / `weightedEstimates` / `seededPick`、`selectInOrder`、`decide`（含合法性和状态版本检查）、`fromDecisionPipeline`，加单元测试 | SDK | 小到中，约 400–600 行含测试 |
| 2 | `modelSelector`（提示骨架、JSON 序号解析、空回答重试、限长、费用计数）+ OpenAI 兼容和 Ollama 两个推理提供方 | SDK | 中，约 400 行含测试 |
| 3 | `MetricSet` 类型，跟正在搬的贡献值 / 角色影响对齐指标名 | SDK | 小，等那条线合并后做 |
| 4 | beastforge：`talkOptions` / `choiceOptions` / `chooseAI` 包成生成器（逻辑不改），`talkChoice` / `choiceTalk` 换成 SDK 流水线，`/api/table-talk` 服务器端改用 `modelSelector`；修 `talkOptions` 写死策略的问题；现有 `table-talk.test.ts` 要全过 | beastforge | 中 |
| 5 | 托管房间 `room/core.ts` 改用 `ControlSourceRegistry` 绑定座位，先只用规则选择器；回放对比改前改后同种子结果一致 | beastforge | 小到中 |
| 6a | 让模型看得见每一步和每一项：生成器给每张牌出一个 `steps` 条目，并把搜索里加在一起的几项（伤害价值、硬直、起手、站位、护盾……）按指标分开返回成 `estimates`；打分公式本身不改，加起来必须等于原来的总分（加测试锁住） | beastforge | 中 |
| 6b | 可选：把同伴策略的一部分移到 `weightedEstimates`，用贡献值报告和角色影响对比胜率后再决定 | beastforge | 大，要试玩和回放验证 |
| 4.1 | 第一个实际用例：慢角色“预判还是等窗口”（见 4.1 节），`./decision` 合并后就做 | beastforge | 中 |
| 7 | 聊天回复和 GM 旁白改成 `RoomAgentDriver` + 推理 / 语音提供方配置 | 两边 | 中，可以晚点做 |

第 1、2、4 步做完就能在 beastforge 上替换现有的桌面聊天，行为不变。6a 做完，模型才能按“每一步 + 每一项分”来判断（Yu 要的效果）。6b 是唯一会改规则 AI 本身表现的一步，放最后。

## 8. 需要 Yu 拍板的问题

1. ~~新代码放新子路径 `./decision`，还是并进现有的 `./control`？~~ 已定（2026-12-19）：新开 `./decision`。
2. 托管房间（线上多人）这一阶段要不要开模型选择？开的话要先做服务器端密钥代理和费用上限。
3. 同伴策略要不要往“选择器权重”方向挪（第 6 步）？挪的话性格更好调，但要一轮回放验证；不挪的话保持在生成器里，最稳。
