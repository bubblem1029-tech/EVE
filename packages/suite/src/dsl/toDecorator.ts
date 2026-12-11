/**
 * DSL → @kkeve/suite 装饰器脚本（纯投影，零 DB / 零框架依赖）
 *
 * 输入：**已展开、已解析**的 stepDsl 清单（内嵌场景已递归展开、source 元素库
 * 引用已解析成 locator 跳、变量已可查表）。输出：可被 Playwright 与 Cypress
 * 两个引擎同时执行的装饰器脚本源码。
 *
 * 为什么生成器放在 suite 包而不是调用方：
 *  1. 同一份 DSL 必须只投影出一种脚本 —— 两端报告一致的前提是执行体一致
 *  2. 探索期由 LLM 生成的 @kkeve/suite 脚本，后续要能回填成 DSL；正反变换
 *     放在同一个包里才闭得上环，否则两边算子语义会各自漂移
 *
 * 分层约定：本模块**不做任何 IO**。DB 装载、内嵌展开、元素库解析、变量表
 * 查询全部留在调用方的 service 层（见 keve 侧 dslLoader）。这样本模块可以被
 * Cypress 浏览器 bundle 直接引用。
 *
 * 关于「不支持就报错」：未知算子渲染成确定性 throw，而不是静默跳过 —— 静默
 * 跳过会让报告出现「验证通过」的假绿。但**已知的纯文案载体**（TEXT 断言、
 * 无 type 的 expectation）不是未知算子，它们只喂 expected 文案，不产生断言。
 */

import {
  isKnownOperation,
  isKnownAssert,
  isTextOnlyAssert,
  parseComparison,
} from './ops.js';
import { detectPortalKind, scopeForChild } from '../core/locator-plan.js';

// ─── 输入 / 输出类型 ──────────────────────────────────────────────────

/** 平台定位跳（context / expectation.context 的元素） */
export interface DslHop {
  type?: string;
  value?: any;
  /** 历史字段：部分步骤把定位写在 selector 上 */
  selector?: string;
  /** 1-based；-1 / undefined 表示不取第几个 */
  index?: number;
}

/** 平台 DSL 值：字面量或 { type, value } 包装 */
export type DslValue =
  | string
  | number
  | null
  | undefined
  | { type?: string; value?: any; variable?: Array<{ key: string; value: any }> };

/** 一条断言 / 预期 */
export interface DslExpectation {
  text?: string;
  type?: string;
  /** 比较维度：text | class | placeholder | style | index | url | title */
  ctype?: string;
  /** 比较方式：include | eq | not.include（chai 风格历史字段） */
  cexpression?: string;
  value?: DslValue;
  context?: DslHop[];
  baseImgUrl?: string;
  /** PAGE_READY 等断言的结构化参数；JSON 列存储，无需迁移 */
  options?: Record<string, any>;
}

/** 一条步骤 */
export interface DslStep {
  id?: number;
  operation?: string | null;
  text?: string;
  value?: DslValue;
  context?: DslHop[];
  wait?: Array<{ waitType?: string; value?: any }>;
  expectation?: DslExpectation[];
  /** 拖拽目标 / 嵌套上下文 */
  child?: any;
  /** MOVE_ELEMENT 等算子的嵌套子动作（如 hover 行后点击「更多」） */
  children?: Array<Record<string, any>>;
  urlPart?: string;
  /**
   * 生命周期标记（由平台装载器合成）：
   *   - phase=precondition 且 soft=true：前置条件失败策略为「跳过」，未满足时 skip 整个场景而非 fail
   */
  lifecycle?: { phase?: 'precondition' | 'teardown'; soft?: boolean };
}

/** 变量表行（按环境列取值） */
export interface DslVariableRow {
  id?: number;
  name?: string;
  variable?: Array<{ key: string; value: any }>;
  [env: string]: any;
}

export interface ToDecoratorOptions {
  /** 平台 stepGroup id（用于生成稳定类名 / 场景 id） */
  stepGroupId: number;
  caseName: string;
  /** 已展开的 DSL 步骤清单 */
  dslList: DslStep[];
  /** 变量取值环境列名（test / rc / pre / online） */
  env: string;
  /** 变量表（按 id 或 name 引用） */
  variableList?: DslVariableRow[];
  /** 账号占位插值：${loginName} / ${pwd} */
  account?: { name: string; password: string };
  /** 是否已注入 SSO cookie（仅写进注释，供执行现场排查） */
  ssoInject?: boolean;
  /** import 来源，默认 @kkeve/suite/keve-test */
  importFrom?: string;
  /** Playwright UI 模式：生成标准 test.describe/test 外壳，执行体保持不变。 */
  ui?: boolean;
  /**
   * 用例执行生命周期（平台 stepGroup.extraInfo.lifecycle 投影）：
   *   - preconditionText：声明式前置，只写进元数据供报告展示
   *   - beforeScripts：脚本前置校验，表达式求值为 `(ctx) => boolean | Promise<boolean>`，
   *     返回 false / 抛错 → 场景 skip（blocked）。仅在支持 before 钩子的引擎生效
   *   - teardownScripts：后置清理脚本，`(ctx) => Promise<void>`，在 finally 中逐条执行，失败只告警
   */
  lifecycle?: {
    preconditionText?: string[];
    beforeScripts?: string[];
    teardownScripts?: string[];
  };
}

// ─── 生成入口 ────────────────────────────────────────────────────────

/** 生成装饰器脚本源码（UTF-8 文本） */
export function toDecorator(options: ToDecoratorOptions): string {
  const { stepGroupId, caseName, dslList, env, account } = options;
  const lifecycle = options.lifecycle || {};
  const hasSoftPrecondition = dslList.some((step) => step?.lifecycle?.soft);
  const hasTeardown = !!(lifecycle.teardownScripts && lifecycle.teardownScripts.length);
  const sceneOptions = buildSceneOptions(lifecycle);
  // 先扫一遍 WRITE_GLOBAL，收集本场景声明的运行时变量名（合法标识符才提升）
  const runtimeVars = collectWriteGlobalVars(dslList);
  const ctx: RenderCtx = {
    env,
    variableList: options.variableList || [],
    account,
    runtimeVars,
  };
  const lines: string[] = [];
  const L = (s: string) => lines.push(s);

  L(`// ⚠️ 自动生成 —— 勿手改：改平台 DSL（stepGroup ${stepGroupId}）后重新生成`);
  L(`// 源: stepGroup ${stepGroupId}「${caseName}」→ @kkeve/suite 装饰器投影`);
  L(`// 环境: ${env} / 账号: ${account ? account.name : '无'} / SSO 注入: ${options.ssoInject ? '开' : '关'}`);
  L(`import { keveModel, keveScene } from '${options.importFrom || '@kkeve/suite/keve-test'}';`);
  L(`import { componentPlanFromRefs } from '${options.importFrom || '@kkeve/suite/keve-test'}';`);
  L('');
  L(`// 平台定位链透传：context 多跳 → ElementRef.chain`);
  L(`const C = (...hops: any[]) => {`);
  L(`  const meta = hops.find(h => h && h.__locatorMeta);`);
  L(`  return {`);
  L(`    chain: hops.filter(h => h && !h.__locatorMeta && String(h.type || '') !== '' && String(h?.value ?? '') !== ''),`);
  L(`    ...(meta ? { scope: meta.scope, portalKind: meta.portalKind, interaction: meta.interaction } : {}),`);
  L(`  };`);
  L(`};`);
  L('');
  L(`@keveModel('M_SG${stepGroupId}', ${q(caseName)})`);
  L(`export class Model_SG${stepGroupId} {`);
  L(`  @keveScene('S${stepGroupId}', ${q(`${caseName}（源 DSL 转译）`)}${sceneOptions ? `, ${sceneOptions}` : ''})`);
  L(`  static async scene_SG${stepGroupId}({ engine, keveGoal, testInfo }: any) {`);
  if (hasSoftPrecondition) {
    L(`    // 软前置条件未满足：Playwright 下 skip 整个场景（blocked）；无 testInfo 的引擎退化为抛错`);
    L(`    const __skipScene = (reason: string) => {`);
    L(`      if (typeof testInfo?.skip === 'function') testInfo.skip(true, reason);`);
    L(`      else throw new Error(reason);`);
    L(`    };`);
  }
  if (runtimeVars.size) {
    // WRITE_GLOBAL 变量提升：顶部声明、原位赋值。声明放在场景函数作用域，
    // 保证跨步骤读写的顺序语义与「先写后读」一致，且同一变量只求值一次。
    L(`    // WRITE_GLOBAL 提升的运行时变量（原位赋值，见对应步骤）`);
    for (const name of [...runtimeVars].sort()) L(`    let ${name}: any;`);
  }

  const bodyStart = lines.length;
  for (let i = 0; i < dslList.length; i++) {
    const d = dslList[i];
    const op = String(d?.operation || '');

    // 就绪门预注册：OPEN_PAGE 后紧跟的 WAIT_RESPONSE 必须合并进导航步骤体
    //（先注册监听、再导航），否则导航期间到达的响应会因「先导航后注册」而丢失。
    if (op === 'OPEN_PAGE') {
      let j = i + 1;
      const gates: DslStep[] = [];
      // 软前置条件的接口校验不能并入导航就绪门，否则会被当作硬失败
      while (j < dslList.length && String(dslList[j]?.operation || '') === 'WAIT_RESPONSE' && !dslList[j]?.lifecycle?.soft) {
        gates.push(dslList[j++]);
      }
      if (gates.length) {
        const seg = renderOpenPageWithGates(d, gates, ctx);
        if (seg.length) appendBlock(lines, seg);
        i = j - 1;
        continue;
      }
    }

    const seg = d?.lifecycle?.soft
      ? wrapSoftPrecondition(renderStep(d, ctx), String(d.text || '前置条件'))
      : renderStep(d, ctx);
    if (seg.length) appendBlock(lines, seg);
  }

  if (hasTeardown) {
    wrapBodyWithTeardown(lines, bodyStart, lifecycle.teardownScripts || [], env, runtimeVars);
  }
  L(`  }`);
  L(`}`);
  L('');
  const decorator = lines.join('\n');
  return options.ui ? toPlaywrightUiSpec(decorator) : decorator;
}

/**
 * 将统一生成的 decorator 脚本投影为 Playwright UI 可直接识别的 spec。
 * 只替换测试注册外壳，不改写 DSL 执行体。
 */
export function toPlaywrightUiSpec(code: string): string {
  const match = code.match(
    /@keveModel\(\s*([\s\S]*?)\s*\)\s*export\s+class\s+[A-Za-z_$][\w$]*\s*\{\s*@keveScene\(\s*([\s\S]*?)\s*\)\s*static\s+async\s+[A-Za-z_$][\w$]*\s*\(\s*\{\s*engine\s*,\s*keveGoal(?:\s*,\s*testInfo)?\s*\}\s*:\s*any\s*\)\s*\{/,
  );
  if (!match) throw new Error('无法将 decorator 脚本转换为 Playwright UI spec');
  const closing = /\n\s*}\s*\n\s*}\s*\n?\s*$/.exec(code);
  if (!closing || closing.index < match.index + match[0].length) {
    throw new Error('无法定位 decorator 场景执行体结束位置');
  }
  const title = (args: string) => {
    const comma = args.indexOf(',');
    return comma < 0 ? args.trim() : `${args.slice(0, comma).trim()} + ': ' + ${args.slice(comma + 1).trim()}`;
  };
  const header = code.slice(0, match.index).replace(
    /import\s+\{\s*keveModel\s*,\s*keveScene\s*\}\s+from\s+['"][^'"]+['"];?/,
    "import { test } from '@kkeve/suite/keve-test';",
  );
  const body = code.slice(match.index + match[0].length, closing.index);
  return [header, `test.describe(${title(match[1])}, () => {`, `  test(${title(match[2])}, async ({ engine, keveGoal, testInfo }: any) => {`, body, '  });', '});', ''].join('\n');
}

/** 软前置条件：整段 keveGoal 包进 try/catch，任何失败都视为「未满足」并 skip 场景 */
function wrapSoftPrecondition(seg: string[], label: string): string[] {
  const reason = q(`前置条件未满足：${label}`);
  return [
    `{`,
    `  let __preMet = true;`,
    `  try {`,
    ...seg.map((line) => `  ${line}`),
    `  } catch (__e: any) {`,
    `    __preMet = false;`,
    `    console.warn(${q(`[前置条件] ${label} 未满足：`)} + String(__e?.message || __e));`,
    `  }`,
    `  if (!__preMet) __skipScene(${reason});`,
    `}`,
  ];
}

/** 后置清理：场景体整体包进 try/finally，无论成败都执行，单条失败只告警 */
function wrapBodyWithTeardown(
  lines: string[],
  bodyStart: number,
  scripts: string[],
  env: string,
  runtimeVars: ReadonlySet<string>,
): void {
  const body = lines.splice(bodyStart).map((line) => `  ${line}`);
  lines.push(`    try {`);
  lines.push(...body);
  lines.push(`    } finally {`);
  lines.push(`      // 后置清理：失败只告警，不影响用例结论`);
  const variables = [...runtimeVars].sort().map((name) => `[${q(name)}]: ${name}`).join(', ');
  lines.push(`      const __ctx = {`);
  lines.push(`        env: ${q(env)},`);
  lines.push(`        fetch: (globalThis as any).fetch?.bind(globalThis),`);
  lines.push(`        variables: Object.freeze({ ${variables} }),`);
  lines.push(`        browserFetch: async (path: string, options: { method?: string; json?: unknown; origin?: string } = {}) => {`);
  lines.push(`          const request = JSON.stringify({ path, method: options.method, json: options.json, origin: options.origin });`);
  lines.push(`          return engine.evaluate('(async ({ path, method, json, origin }) => {' +`);
  lines.push(`            'const url = new URL(path, location.origin);' +`);
  lines.push(`            'if ((origin && origin !== location.origin) || url.origin !== location.origin || typeof path !== "string" || !path.startsWith("/")) throw new Error("Cleanup requires a same-origin API path");' +`);
  lines.push(`            'const response = await fetch(url.href, { method, credentials: "same-origin", redirect: "error", ' +`);
  lines.push(`            '...(json === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(json) }) });' +`);
  lines.push(`            'return { ok: response.ok, status: response.status, body: await response.text() };' +`);
  lines.push(`            '})(' + request + ')');`);
  lines.push(`        },`);
  lines.push(`      };`);
  for (const script of scripts) {
    lines.push(`      try {`);
    lines.push(`        await (new Function('ctx', ${q(`return (${script})(ctx)`)}))(__ctx);`);
    lines.push(`      } catch (__e: any) {`);
    lines.push(`        console.error(${q('[后置清理] 执行失败：')} + String(__e?.message || __e));`);
    lines.push(`      }`);
  }
  lines.push(`    }`);
}

/** @keveScene 第三个参数：声明式前置 + 脚本前置校验（清理走 finally，不用 afterHook） */
function buildSceneOptions(lifecycle: NonNullable<ToDecoratorOptions['lifecycle']>): string {
  const parts: string[] = [];
  if (lifecycle.preconditionText?.length) {
    parts.push(`precondition: [${lifecycle.preconditionText.map((text) => q(text)).join(', ')}]`);
  }
  if (lifecycle.beforeScripts?.length) {
    const calls = lifecycle.beforeScripts.map((script) =>
      `      if (!(await (new Function('ctx', ${q(`return (${script})(ctx)`)}))({ fetch: (globalThis as any).fetch?.bind(globalThis) }))) return false;`,
    ).join('\n');
    parts.push([
      `before: async () => {`,
      `      console.log('[前置条件] 执行脚本校验');`,
      calls,
      `      return true;`,
      `    }`,
    ].join('\n'));
  }
  return parts.length ? `{ ${parts.join(', ')} }` : '';
}

function appendBlock(lines: string[], seg: string[]): void {
  lines.push('');
  for (const s of seg) lines.push(s);
}

// ─── 步骤转译 ────────────────────────────────────────────────────────

interface RenderCtx {
  env: string;
  variableList: DslVariableRow[];
  account?: { name: string; password: string };
  /**
   * 本场景内由 WRITE_GLOBAL 声明的运行时变量名（提升为场景函数局部变量）。
   *
   * 平台模型：`WRITE_GLOBAL` 求值一个 JS 表达式并「写全局」，后续步骤用
   * `${name}` 引用。旧引擎与老实现都只求值不落库（见 old_back 的
   * dslSceneGenerator），导致 `${name}` 变成字面量透传。
   *
   * 这里不引入引擎侧变量表，而是把变量提升为**场景函数的局部变量**：
   * 顶部 `let X: any;` 声明，WRITE_GLOBAL 原位 `X = await engine.evaluate(expr)`。
   * 这样同一变量在多处引用时只求值一次（表达式可能非幂等，如 `+Date.now()`），
   * 「求值一次、多处复用」由语言层面保证。
   */
  runtimeVars: Set<string>;
}

function renderStep(d: DslStep, ctx: RenderCtx): string[] {
  const op = d.operation as string | null;
  // operation 为空 = 内嵌场景引用：正常路径下装载器已递归展开，走到这里说明
  // 展开漏了（如引用了空场景）。静默跳过会让后续步骤在错误页面上跑，故显式报错。
  if (!op) {
    return [
      `throw new Error(${q(`内嵌场景引用未展开（步骤「${String(d.text || '')}」，id=${d.id ?? '未知'}）`)});`,
    ];
  }
  if (!isKnownOperation(op)) {
    return [
      `throw new Error(${q(
        `不支持的 DSL 操作「${op}」: ${String(d.text || '')} —— 请移除该步骤，或先为该算子补齐转译规则`,
      )});`,
    ];
  }

  const out: string[] = [];
  const stepText = String(d.text || op);
  const chain = chainExpr(d.context, ctx);
  // MOVE_ELEMENT 的断言语义是「被移动的这一行/这棵树」：
  // 平台把行内装饰元素（复选框、icon）录成了只有 class 一跳的全页断言，
  // 全页校验会被其它行的同名元素撑爆（如“该行无 icon”其实全页有 57 个）。
  // 这里把「只有一跳 class」的断言收敛到被移动元素范围内，语义与录制意图一致。
  const expectations = (d.expectation || []).map((e) =>
    op === 'MOVE_ELEMENT' ? scopeHoverAssertion(e, d.context) : e,
  );
  const expLines: string[] = [];
  for (const e of expectations) {
    const a = renderExpectation(e, ctx);
    if (a) expLines.push(a);
  }

  // ── 短路判据：expected 是否已被 fn 内的可执行事实**完全**覆盖 ──
  // 每条 expectation 渲染成功 ⇔ 它落下了一条可执行断言，此时 expected 只是这批
  // 断言的转述，断言全过即 expected 达成。两种形态满足该等式：
  //   a) exps 与 expLines 都为空 —— 平台存下来的 expected 只是「操作完成，页面正常
  //      响应」这句占位文案，不含可判定语义。让 Agent 去评测它，它既无判据可依，
  //      又会顺着步骤文案继续往下做（实测会越界把后续步骤的动作一并执行，再撞上
  //      步数上限，把一步已成功的动作判成失败）。
  //   b) 全部 expectation 都是可执行断言。
  // 只要出现 TEXT / 无 type 的「纯文案期望」、或某条断言渲染成 null，等式不成立，
  // expected 就携带了断言覆盖不到的人话语义，必须保留评测阶段交给 Agent，不能短路。
  const exps = expectations;
  // 注意：必须在补自动断言之前取值 —— 补断言会让 expLines 比 exps 多一条。
  const expectedFullyCovered = expLines.length === exps.length;

  // 页面级步骤例外：navigate / refresh 不抛错只证明「导航动作已下发」，不证明
  // 「目标页面真的渲染出来了」—— 403、登录跳转、空白页同样是成功返回。
  // 只有当该步骤仍只靠导航/刷新自身动作、没有显式元素或值断言时才保留 Agent 评测；
  // 若 DSL 作者已为页面级步骤提供了可执行断言（例如紧跟的 WAIT_EVENTS 被合并进本步），
  // 那该断言就是「页面渲染」的自证事实，允许走 deterministic 短路，避免本地/无
  // LLM 配置时页面明明渲染成功却因 Agent 无判据而误判 fail。
  const isPageLevelOp =
    (op === 'OPEN_PAGE' || op === 'REDIRECT_TO' || op === 'REFRESH_PAGE')
    ;

  // ── 输入类步骤的确定性补强 ──
  // INPUT_ELEMENT 若没有显式断言，平台存下来的 expected 只是「操作完成，页面正常响应」，
  // 对评测层没有任何约束：Agent 无法据此判断本步是否已完成，于是倾向于继续往下做，
  // 越界填完整张表单后撞上步数上限，把一步已成功的动作判成失败。
  // 这里由编译器补一条「输入框的值等于输入内容」的断言 —— 它是对该步骤最自然、
  // 也最贴近事实的期望，使 expected 从一句空话变成可执行、可短路的确定性事实。
  // 仅在完全没有 expectation 时补：作者写了 expectation（哪怕只是 TEXT 文案），
  // 就说明本步有自己表达的后置条件，不叠加新语义去覆盖它。
  let autoValueAssertion = '';
  if (op === 'INPUT_ELEMENT' && exps.length === 0) {
    // 输入值走 valueExpr：运行时变量生成裸表达式，字面量走 JSON 字符串。
    // 未解析引用会在这里编译期抛错 —— 这正是本次假绿的直接来源：若输入值与
    // 补断言的期望值是同一个未解析字面量，等式天然成立，用例必然假绿通过。
    const inputValueExpr = valueExpr(d.value, ctx, 'INPUT_ELEMENT 输入值');
    const inputChain = chainExprOrNull(d.context, ctx);
    if (inputValueExpr && inputChain) {
      autoValueAssertion = `await engine.expectValue(${inputValueExpr}, ${inputChain}); // 编译器补断言：输入框值等于输入内容`;
      expLines.push(autoValueAssertion);
    }
  }

  const expected = autoValueAssertion
    ? `元素${describeChain(d.context)}的输入值等于「${describeValue(d.value, ctx)}」`
    : expectedTextOf(expectations, (e) => resolveExpectationValue(e, ctx));

  // 点击类步骤把「记录目标」作为结构化元数据下发给引擎，避免运行时再按源码形态反推：
  // Playwright 与 Cypress 生成的定位源码格式不同，统一由编译器产出同一份 target。
  const clickTarget = op === 'CLICK_ELEMENT' || op === 'FORCE_CLICK_ELEMENT' || op === 'DB_CLICK_ELEMENT'
    ? clickTargetOf(d.context)
    : '';

  const emit = (body: string[]) => {
    // 页面级步骤例外只在没有任何可执行断言时生效；有断言时允许短路。
    const executableLineCount = body.length + expLines.length;
    const pageLevelOp = isPageLevelOp && executableLineCount === 0;
    // 短路条件：expected 已被 fn 完全覆盖，且 fn 里确实有可执行内容 ——
    // body 与断言都为空说明该步骤既无动作也无校验，不能凭「没报错」判通过。
    // P1 纵深防御：断言里若残留未解析占位符，说明解析链路有漏（正常已在
    // stringExpr 处编译期报错），一律不许短路 —— 自证式断言不能当作确定性事实。
    // stringExpr 对已知合法引用生成 ${String(X)} 模板，运行时变量在这里不是
    // 「未解析占位符」，不应阻断确定性短路。其余残留 ${...} 仍是解析漏洞。
    const hasUnresolved = [...body, ...expLines].some((b) => {
      for (const m of String(b).matchAll(/\$\{([^}]+)\}/g)) {
        const raw = String(m[1]).trim();
        const name = /^String\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)$/.exec(raw)?.[1] || raw;
        if (!ctx.runtimeVars.has(name)) return true;
      }
      return false;
    });
    const deterministic =
      expectedFullyCovered && !pageLevelOp && executableLineCount > 0 && !hasUnresolved;
    out.push(`await keveGoal({ step: ${q(stepText)}, expected: ${q(expected)}${deterministic ? ', deterministic: true' : ''}${clickTarget ? `, clickTarget: ${q(clickTarget)}` : ''} }, async () => {`);
    for (const b of [...body, ...expLines]) out.push(`  ${b}`);
    out.push(`});`);
  };

  switch (op) {
    case 'OPEN_PAGE': {
      const resolved = resolveOpenPage(d, ctx);
      const body: string[] = [];
      if (resolved.url) {
        body.push(`// 目标页面解析来源: ${resolved.via}`);
        body.push(`await engine.navigate(${codeLiteral(resolved.url, 'OPEN_PAGE 目标 URL')});`);
      } else {
        body.push(
          `throw new Error(${q(
            `OPEN_PAGE 无法解析有效 URL（步骤文案「${stepText}」，value=${JSON.stringify(d.value)}）`
            + ' —— 该步骤未配置页面变量，且文案未能匹配到变量表中的页面模板',
          )});`,
        );
      }
      body.push(...waitExprs(d));
      emit(body);
      break;
    }
    case 'REDIRECT_TO': {
      // 历史算子：目标 URL 常在 value，也可能写在步骤文案的引号里
      const direct = resolveValue(d.value, ctx);
      const fromText = /[「"'“]([^」"'”]{4,})[」"'”]/.exec(String(d.text || ''))?.[1] || '';
      const raw = direct || fromText;
      const url = /^https?:\/\//i.test(raw) ? raw : raw ? `https://${raw}` : '';
      if (!url) {
        throw new Error(`REDIRECT_TO 未解析到目标 URL: ${stepText}`);
      }
      emit([`await engine.navigate(${codeLiteral(url, 'REDIRECT_TO 目标 URL')});`, ...waitExprs(d)]);
      break;
    }
    case 'CLICK_ELEMENT':
      emit([`await engine.click(${chain});`, ...waitExprs(d)]);
      break;
    case 'FORCE_CLICK_ELEMENT':
      emit([`await engine.forceClick(${chain});`, ...waitExprs(d)]);
      break;
    case 'DB_CLICK_ELEMENT':
      emit([`await engine.dblClick(${chain});`, ...waitExprs(d)]);
      break;
    case 'CHECK_TEXT': {
      // 平台把「校验文案」建模成一个步骤，真正的期望放在 expectation 里
      // （type=TEXT_EXIST）。所以这里不产生操作体，只让 expLines 生效。
      // 少数步骤把待检文案直接放在 value：此时补一条包含断言，与老引擎
      // cy.contains(value).should('be.visible') 语义对齐。
      const val = resolveValue(d.value, ctx);
      emit(val ? [`await engine.expectText(${valueExpr(d.value, ctx, 'CHECK_TEXT 待检文案')}, ${chain});`] : []);
      break;
    }
    case 'INPUT_ELEMENT': {
      const val = resolveValue(d.value, ctx);
      if (!val) {
        throw new Error(`INPUT_ELEMENT 缺少输入值，拒绝生成可误报通过的跳过步骤: ${stepText}`);
      }
      emit([`await engine.type(${valueExpr(d.value, ctx, 'INPUT_ELEMENT 输入值')}, ${chain});`, ...waitExprs(d)]);
      break;
    }
    case 'UPLOAD_FILE': {
      // 文件上传算子：value = 图片/文件来源（https URL 或本地路径），
      // context 指向 input[type=file] 本身（display:none 也能设）或上传组件触发区。
      // 历史背景：上传必配图类用例（如 S439）当年因自动化吊不起系统文件选择器，
      // 被迫退化成「断言必填校验拦截」的负向用例 —— 本算子补齐正向创建闭环的能力。
      const val = resolveValue(d.value, ctx);
      if (!val) {
        throw new Error(`UPLOAD_FILE 缺少文件来源（URL 或本地路径），拒绝生成可误报通过的跳过步骤: ${stepText}`);
      }
      emit([`await engine.upload(${valueExpr(d.value, ctx, 'UPLOAD_FILE 文件来源')}, ${chain});`, ...waitExprs(d)]);
      break;
    }
    case 'MOVE_ELEMENT': {
      // 历史 DSL 把「hover 到某行后再点行内操作」建模成 children:
      // MOVE_ELEMENT(context=行) + CLICK_ELEMENT(context=更多)。
      // 只生成 hover 会漏掉动作，下一步「点删除」必然因下拉未展开而失败。
      // 「移动到某处后输入/清空」（如移动到字段列表点搜索框再输入关键字）
      // 也走同一 children 建模：INPUT_ELEMENT / CLEAN。
      const childActions: string[] = [];
      for (const childAction of Array.isArray(d.children) ? d.children : []) {
        const childOp = String(childAction?.operation || '');
        // 子动作只记录了行内元素的相对定位（如 input[placeholder=...]），
        // 但父步骤在 iframe 里时，子动作必须继承父链的 iframe 上下文；
        // 否则会到主文档里找行内控件，永远落空。
        const childContext = Array.isArray(childAction?.context) ? childAction.context : [];
        const isPortalChild = scopeForChild(childContext) === 'portal';
        const portalKind = isPortalChild ? detectPortalKind(childContext) : undefined;
        const childHops = chainExprOrNull(
          isPortalChild ? childContext : inheritFrameHops(childContext, d.context),
          ctx,
          isPortalChild ? { scope: 'portal', portalKind, interaction: childOp === 'CLICK_ELEMENT' ? 'click' : undefined } : undefined,
        );
        if (!childHops) continue;
        if (childOp === 'CLICK_ELEMENT') {
          if (isPortalChild && portalKind) {
            childActions.push(`if (engine.executeComponentStrategy) await engine.executeComponentStrategy(componentPlanFromRefs(${q(portalKind)}, ${chain}, ${childHops})); else { await engine.hover(${chain}); await engine.click(${childHops}); }`);
          } else {
            childActions.push(`await engine.click(${childHops});`);
          }
        }
        else if (childOp === 'FORCE_CLICK_ELEMENT') childActions.push(`await engine.forceClick(${childHops});`);
        else if (childOp === 'INPUT_ELEMENT') {
          const childVal = resolveValue(childAction?.value, ctx);
          if (!childVal) {
            throw new Error(`MOVE_ELEMENT 子动作 INPUT_ELEMENT 缺少输入值，拒绝生成可误报通过的跳过步骤: ${stepText}`);
          }
          childActions.push(`await engine.type(${valueExpr(childAction?.value, ctx, 'MOVE_ELEMENT 子动作输入值')}, ${childHops});`);
        }
        else if (childOp === 'CLEAN') childActions.push(`await engine.clear(${childHops});`);
        else if (childOp) {
          throw new Error(`MOVE_ELEMENT 子动作「${childOp}」暂不支持: ${stepText}`);
        }
      }
      emit([`await engine.hover(${chain});`, ...childActions, ...waitExprs(d)]);
      break;
    }
    case 'SCROLL':
      emit([`await engine.scroll(${chain});`, ...waitExprs(d)]);
      break;
    case 'CLEAN':
      emit([`await engine.clear(${chain});`, ...waitExprs(d)]);
      break;
    case 'WAIT_EVENTS': {
      // 元素就绪门：context 带 selector 时按元素真实状态等待，不退化成固定延时
      const sel = firstContextSelector(d.context);
      if (sel) {
        const budget = Math.round(waitMs(d) || 10000);
        emit([`await engine.waitForElement(${codeLiteral(sel, 'WAIT_EVENTS 元素就绪门')}, { timeout: ${budget} });`]);
        break;
      }
      const ms = waitMs(d);
      if (ms > 0) emit([`await engine.wait(${ms});`]);
      else throw new Error(`WAIT_EVENTS 缺少有效时长或目标元素: ${stepText}`);
      break;
    }
    case 'WAIT_RESPONSE': {
      const urlPart = resolveValue(d.value, ctx) || String(d.urlPart || '');
      if (!urlPart) {
        throw new Error(`WAIT_RESPONSE 缺少目标 URL，拒绝生成可误报通过的跳过步骤: ${stepText}`);
      }
      const opts = waitResponseOptions(d);
      emit([`await engine.waitForResponse(${codeLiteral(urlPart, 'WAIT_RESPONSE 目标 URL')}${opts});`]);
      break;
    }
    case 'REFRESH_PAGE':
      emit([`await engine.refresh();`, ...waitExprs(d)]);
      break;
    case 'DRAGGING': {
      // 拖拽：context 为源，value/child 携带目标链；缺失目标不得伪装成悬停成功
      const rawValue = d.value as any;
      const valueCtx = Array.isArray(rawValue)
        ? rawValue
        : (rawValue && typeof rawValue === 'object'
          ? rawValue.context || rawValue.value
          : undefined);
      const targetCtx = valueCtx || d.child?.context || d.child;
      if (Array.isArray(targetCtx) && targetCtx.length) {
        emit([`await engine.drag(${chainExpr(normalizeDragSource(d.context), ctx)}, ${chainExpr(targetCtx, ctx)});`, ...waitExprs(d)]);
      } else {
        throw new Error(`DRAGGING 缺少目标元素，拒绝退化为悬停: ${stepText}`);
      }
      break;
    }
    case 'JAVASCRIPT': {
      const expr = resolveValue(d.value, ctx) || (typeof d.child === 'string' ? d.child : d.child?.value);
      if (!expr) throw new Error(`JAVASCRIPT 缺少表达式: ${stepText}`);
      emit([`await engine.evaluate(${q(String(expr))});`, ...waitExprs(d)]);
      break;
    }
    case 'WRITE_GLOBAL': {
      // 真实数据里表达式写在 context 的 javascript 跳上，value 只是变量名
      const jsHop = firstHopOfType(d.context, 'javascript');
      const expr = jsHop ? String(jsHop.value ?? '') : resolveValue(d.value, ctx) || (typeof d.child === 'string' ? d.child : d.child?.value);
      if (!expr) throw new Error(`WRITE_GLOBAL 缺少表达式: ${stepText}`);
      const varName = writeGlobalVarName(d, ctx);
      // 变量提升后的写入：值必须落到场景局部变量上，后续 `${name}` 才有来源。
      // 非合法标识符（变量名缺失/非法）时不提升，退化为只求值不落库 ——
      // 这种情况下任何 `${name}` 引用会在解析处编译期报错，不会静默假绿。
      emit([
        varName
          ? `${varName} = await engine.evaluate(${q(String(expr))});`
          : `await engine.evaluate(${q(String(expr))});`,
      ]);
      break;
    }
    case 'STABILIZE_PAGE': {
      const rawValue = d.value as any;
      const options = rawValue && typeof rawValue === 'object'
        ? (rawValue.value && typeof rawValue.value === 'object' ? rawValue.value : rawValue)
        : rawValue;
      if (!options || (typeof options === 'object' && !Object.keys(options).length)) {
        throw new Error(`STABILIZE_PAGE 缺少稳定化配置: ${stepText}`);
      }
      emit([`await engine.stabilizePage(${JSON.stringify(options)});`, ...waitExprs(d)]);
      break;
    }
    case 'SCREEN_SHOT':
    case 'SCREENSHOT':
    case 'TAKE_SCREENSHOT': {
      // 平台截图步骤 → 基线对比断言（无基线建候选，超阈值抛 ScreenshotDiffError）
      const shotName = resolveValue(d.value, ctx) || sanitizeShotKey(stepText);
      const shotChain = chainExprOrNull(d.context, ctx);
      // 区域截图容错：元素不在当前页面（权限阻断等）时降级为整页截图，
      // 是否一致由基线比对决定，截图本身不做权限硬门。
      if (shotChain) {
        out.push(`await keveGoal({ step: ${q(stepText)}, expected: ${q(expected)} }, async () => {`);
        out.push(`  try {`);
        const shotKeyExpr = codeLiteral(shotName, 'SCREENSHOT 基线 key');
        out.push(`    await engine.screenshot(${shotKeyExpr}, ${shotChain});`);
        out.push(`  } catch (_shotErr: any) {`);
        out.push(`    // 区域截图失败（元素不在页面上，如权限阻断/加载异常）—— 降级为整页截图`);
        out.push(`    if (/timeout|waiting.*locator|not found|no element/i.test(String(_shotErr?.message || ''))) {`);
        out.push(`      console.warn('[dsl] 区域截图降级为整页截图:', ${shotKeyExpr}, _shotErr?.message);`);
        out.push(`      await engine.screenshot(${shotKeyExpr});`);
        out.push(`    } else { throw _shotErr; }`);
        out.push(`  }`);
        for (const e of d.expectation || []) {
          const a = renderExpectation(e, ctx);
          if (a) out.push(`  ${a}`);
        }
        out.push(`});`);
      } else {
        emit([`await engine.screenshot(${codeLiteral(shotName, 'SCREENSHOT 基线 key')});`, ...waitExprs(d)]);
      }
      break;
    }
    default:
      // isKnownOperation 已放行全部已知算子；走到这里说明表与 switch 不同步
      emit([
        `throw new Error(${q(
          `算子「${op}」已在算子表登记但缺少转译实现: ${stepText} —— 请补齐 toDecorator 的 switch 分支`,
        )});`,
      ]);
  }
  return out;
}

/**
 * OPEN_PAGE + 紧随其后的 WAIT_RESPONSE 就绪门，合并为一个 keveGoal 步骤。
 *
 * 预注册时序：
 *   const __gate0 = engine.waitForResponse(urlPart, {...});  // 调用瞬间同步注册监听
 *   await engine.navigate(url);                             // 然后才触发导航
 *   await __gate0;                                          // 导航期间的响应也能命中
 */
function renderOpenPageWithGates(d: DslStep, gates: DslStep[], ctx: RenderCtx): string[] {
  const out: string[] = [];
  const stepText = String(d.text || 'OPEN_PAGE');
  const gateTexts = gates.map((g) => String(g.text || '')).filter(Boolean);
  const gateExpects = gates
    .filter((g) => (g.expectation || []).length > 0)
    .map((g) => expectedTextOf(g.expectation || [], (e) => resolveExpectationValue(e, ctx)))
    .filter(Boolean);
  const expected =
    [...gateTexts, ...gateExpects].filter(Boolean).join('；') || '打开目标页面并等待就绪响应';
  const resolved = resolveOpenPage(d, ctx);
  const body: string[] = [];
  if (!resolved.url) {
    body.push(
      `throw new Error(${q(
        `OPEN_PAGE 无法解析有效 URL（步骤文案「${stepText}」，value=${JSON.stringify(d.value)}）`
        + ' —— 该步骤未配置页面变量，且文案未能匹配到变量表中的页面模板',
      )});`,
    );
  } else {
    gates.forEach((g, gi) => {
      const urlPart = resolveValue(g.value, ctx) || String(g.urlPart || '');
      if (!urlPart) return; // 就绪门无目标 URL 时跳过注册，由普通 WAIT_RESPONSE 分支报错
      body.push(`const __gate${gi} = engine.waitForResponse(${codeLiteral(urlPart, '就绪门目标 URL')}${waitResponseOptions(g)}); // 预注册就绪门`);
    });
    body.push(`// 目标页面解析来源: ${resolved.via}`);
    body.push(`await engine.navigate(${codeLiteral(resolved.url, 'OPEN_PAGE 目标 URL')});`);
    gates.forEach((g, gi) => {
      const urlPart = resolveValue(g.value, ctx) || String(g.urlPart || '');
      if (urlPart) body.push(`await __gate${gi}; // 等 ${String(g.text || '就绪响应')}`);
    });
  }
  out.push(`await keveGoal({ step: ${q(stepText)}, expected: ${q(expected)} }, async () => {`);
  for (const b of body) out.push(`  ${b}`);
  out.push(`});`);
  return out;
}

// ─── 断言转译 ────────────────────────────────────────────────────────

/** 计算 expected 文案所需的最小上下文（与脚本投影共用，保证报告与脚本同文案） */
export interface ExpectedRenderContext {
  env: string;
  variableList?: DslVariableRow[];
  account?: { name: string; password: string };
}

/**
 * 步骤 expected 文案的**公开**入口。
 *
 * 投影脚本（toDecorator）与报告 outline（run-dsl-task / report-data）必须产出
 * 同一份文案，否则会出现「报告的预期」与「评测 Agent 看到的预期」不一致 ——
 * 那正是「报错4」这类标签被当成字面量去页面搜索的根因。调用方统一走这里。
 */
export function stepExpectedText(step: DslStep, ctx: ExpectedRenderContext): string {
  const renderCtx: RenderCtx = {
    env: ctx.env,
    variableList: ctx.variableList || [],
    account: ctx.account,
    // 报告文案入口拿不到整份 dslList，无法识别场景内 WRITE_GLOBAL 变量。
    // 这里只产出人话文案（未解析引用原样保留，便于排障），不需要运行时变量表。
    runtimeVars: new Set<string>(),
  };
  return expectedTextOf(step.expectation || [], (e) => resolveExpectationValue(e, renderCtx));
}

/**
 * 步骤的 expected 文案 —— 喂给评测 Agent 判断「预期是否真的达成」。
 *
 * 平台 expectation[].text 常常只是录制期标签（「报错1」「报错4」），不携带
 * 任何可判定语义；真实预期藏在同一条 expectation 的 type + value + context 里
 * （如 ELEMENT_NOT_EXIST + includes「业务逻辑错误」= 页面不应出现该错误）。
 * 只把标签交给评测 Agent，它会去页面上找字面量「报错4」并据此误判失败。
 *
 * 因此按「可执行断言语义优先、标签作为备注」组装：
 *   - 有可执行断言 → 渲染成人话（页面不存在包含「业务逻辑错误」的内容）；
 *   - 纯文案载体（TEXT / 无 type）→ 标签本身就是人话，直接采用；
 *   - 一个断言都渲染不出来时，退回平台标签，最后兜底为通用文案。
 */
function expectedTextOf(
  expectations: DslExpectation[],
  resolveValue: (e: DslExpectation) => string,
): string {
  const semantic: string[] = [];
  const labelOnly: string[] = [];

  for (const e of expectations) {
    const label = rewriteLegacyCopy(String(e.text || '')).trim();
    const type = String(e.type || '');
    if (!type || isTextOnlyAssert(type)) {
      if (label) labelOnly.push(label);
      continue;
    }
    const phrase = describeExpectation(e, resolveValue(e));
    // 未知断言在 renderExpectation 里会确定性报错；这里不能让 expected 抢先崩，
    // 退化成标签即可，真正的失败由断言渲染抛出。
    if (phrase) semantic.push(label && !phrase.includes(label) ? `${phrase}（${label}）` : phrase);
    else if (label) labelOnly.push(label);
  }

  const parts = [...semantic, ...labelOnly].filter(Boolean);
  return parts.length ? parts.join('；') : '操作完成，页面正常响应';
}

/** 单条可执行断言 → 人类可读预期；返回 null 表示无法给出语义（由调用方兜底） */
function describeExpectation(e: DslExpectation, val: string): string | null {
  const type = String(e.type || '');
  const target = describeChain(e.context);
  const value = String(val ?? '');

  switch (type) {
    case 'ELEMENT_EXIST':
      return `页面存在${target}`;
    case 'ELEMENT_NOT_EXIST':
      return `页面不存在${target}`;
    case 'ELEMENT_VISIBLE':
      return `${target}可见`;
    case 'ELEMENT_NOT_VISIBLE':
      return `${target}不可见`;
    case 'TEXT_EXIST':
      if (isPageTitleAssertion(e)) return `页面标题包含「${value}」`;
      return `页面存在包含「${value}」的内容${target}`;
    case 'TEXT_NOT_EXIST':
      if (!value.trim()) return null;
      return `页面不存在包含「${value}」的内容${target}`;
    case 'TEXT_EQUAL':
      return `元素${target}文本等于「${value}」`;
    case 'EXPECTED_VALUE': {
      const ctype = String(e.ctype || 'text').toLowerCase();
      const { mode, negated } = parseComparison(String(e.cexpression || 'include'));
      const dim = { text: '文本', class: '类名', placeholder: '占位提示', style: '样式', index: '元素个数' }[ctype] || ctype;
      if (ctype === 'index') return `元素${target}个数等于 ${value}`;
      const op = mode === 'eq' ? (negated ? '不等于' : '等于') : (negated ? '不包含' : '包含');
      return `元素${target}的${dim}${op}「${value}」`;
    }
    case 'EXPECTED__PAGET_VALUE': {
      const ctype = String(e.ctype || 'url').toLowerCase();
      const { mode, negated } = parseComparison(String(e.cexpression || 'eq'));
      const dim = ctype === 'title' ? '标题' : '地址';
      const op = mode === 'eq' ? (negated ? '不等于' : '等于') : (negated ? '不包含' : '包含');
      return `页面${dim}${op}「${value}」`;
    }
    case 'SCREEN_SHOT_COMPARE':
    case 'SCREENSHOT_COMPARE':
    case 'IMAGE_COMPARE':
      return `页面截图与基线「${value || e.text || ''}」一致`;
    case 'PAGE_READY':
      return '页面渲染未出现白屏';
    default:
      return null;
  }
}

/** 定位链 → 人类可读描述（评测 Agent 据此知道「在哪个区域」观察） */
function describeChain(context: DslHop[] | undefined): string {
  let hops: CollectedHop[];
  try {
    hops = collectHops(context);
  } catch {
    return '';
  }
  if (!hops.length) return '';
  // 单跳文本包含：平台最常见的「页面不应出现某文案」录制形态
  if (hops.length === 1 && (hops[0].type === 'includes' || hops[0].type === 'text')) {
    return `包含「${hops[0].value.trim()}」的元素`;
  }
  const parts = hops.map((h) => {
    const text = h.value.trim();
    if (h.type === 'includes' || h.type === 'text') return `包含「${text}」`;
    if (h.type === 'selector') return `选择器「${text}」`;
    return `${h.type}=「${text}」`;
  });
  return `（${parts.join(' → ')}）`;
}

/**
 * 从记录下来的定位链里取「点击目标」文案。
 *
 * 只认 `includes` / `text` 这类文本命中跳；selector / class 之类没有人类可读
 * 目标，返回空串（此时引擎侧不会做替代目标校验，行为与改动前一致）。
 */
function clickTargetOf(context: DslHop[] | undefined): string {
  try {
    const hops = collectHops(context);
    for (let i = hops.length - 1; i >= 0; i -= 1) {
      const hop = hops[i];
      if ((hop.type === 'includes' || hop.type === 'text') && hop.value.trim()) {
        return hop.value.trim();
      }
    }
  } catch {
    // 定位链无法解析时不下发目标，交由运行时兜底
  }
  return '';
}

/**
 * 渲染一条 expectation 为 engine 断言；返回 null 表示「纯文案载体，不产生断言」。
 *
 * 注意投影脚本**不输出 `react: false`**：可执行断言只证明预期的一个子集，
 * fn 执行成功不等于 expected 已达成，所以每个 goal 都保留评测阶段 —— Agent
 * 先观察真实页面评测，达成即放行，未达成再继续探索；断言失败由引擎侧统一
 * 参与终局覆盖，不允许被评审判成 pass。
 */
function renderExpectation(e: DslExpectation, ctx: RenderCtx): string | null {
  const type = String(e.type || '');

  // 无 type / TEXT：纯「期望文案」载体，只喂 keveGoal.expected，不是断言
  if (!type || isTextOnlyAssert(type)) return null;

  const comment = e.text ? ` // ${rewriteLegacyCopy(e.text)}` : '';
  const chain = chainExpr(e.context, ctx);
  // 断言值双轨：val 是人话文案（expected 用），valExpr 是脚本里的可执行表达式。
  // 二者必须分开 —— 文案里保留 `${X}` 便于排障，代码里未解析引用必须编译期报错。
  const val = resolveExpectationValue(e, ctx);
  const valExpr = expectationValueExpr(e, ctx);

  if (!isKnownAssert(type)) {
    // 未知断言不得静默跳过（旧实现只吐注释 = 断言不执行，是假绿的来源之一）
    return `throw new Error(${q(
      `不支持的断言类型「${type}」: ${e.text || ''} —— 请移除该断言，或先为该类型补齐转译规则`,
    )});`;
  }

  switch (type) {
    case 'ELEMENT_EXIST':
      return `await engine.expectExists(${chain});${comment}`;
    case 'ELEMENT_NOT_EXIST':
      return `await engine.expectNotExists(${chain});${comment}`;
    case 'ELEMENT_VISIBLE':
      return `await engine.expectVisible(${chain});${comment}`;
    case 'ELEMENT_NOT_VISIBLE':
      return `await engine.expectHidden(${chain});${comment}`;
    case 'TEXT_EXIST':
      // 平台把「校验页面标题包含 X」也存成 TEXT_EXIST + 默认 body 上下文。
      // 直接断言 body 文本会把标题里的命中判成失败（页面标题 ≠ 正文文案），
      // 按步骤/断言文案识别出页面标题语义，落到 title 维度。
      if (isPageTitleAssertion(e)) {
        return `await engine.expectTitle(${valExpr});${comment}`;
      }
      return `await engine.expectText(${valExpr}, ${chain});${comment}`;
    case 'TEXT_NOT_EXIST':
      // 平台里存在「只打开页面」类用例：断言存成 TEXT_NOT_EXIST 但期望值为空串。
      // 空串对任何页面都成立，属于无实际约束的占位断言；若照原样下发会变成
      // 「body 文本不包含空串」并永远失败（旧 Cypress 编译器同样只在期望值非空时
      // 才生成 text-absent 校验）。这里按同一语义跳过。
      if (!String(val || '').trim()) return null;
      return `await engine.expectNotText(${valExpr}, ${chain});${comment}`;
    case 'TEXT_EQUAL':
      return `await engine.expectTextEquals(${valExpr}, ${chain});${comment}`;
    case 'EXPECTED_VALUE':
      return renderExpectedValue(e, val, valExpr, chain, comment);
    case 'EXPECTED__PAGET_VALUE':
      return renderPageValue(e, val, valExpr, comment);
    case 'SCREEN_SHOT_COMPARE':
    case 'SCREENSHOT_COMPARE':
    case 'IMAGE_COMPARE': {
      // value 为基线 key（老平台基线 id 可回溯迁移来源）
      const shotName = String(e.options?.baselineKey || val || e.text || '').trim()
        || sanitizeShotKey(e.text || 'baseline');
      const shotChain = chainExprOrNull(e.context, ctx);
      const shotKeyExpr = codeLiteral(shotName, 'SCREENSHOT 断言基线 key');
      const options = e.options && typeof e.options === 'object' ? { ...e.options } : {};
      if (options.threshold === undefined && options.approvedThresholdPct !== undefined) {
        options.threshold = Number(options.approvedThresholdPct);
      }
      if (options.lastRunThreshold === undefined && options.lastRunThresholdPct !== undefined) {
        options.lastRunThreshold = Number(options.lastRunThresholdPct);
      }
      if (options.captureMode === 'fullPage') options.fullPage = true;
      const shotOptsExpr = JSON.stringify(options);
      if (shotChain) {
        return [
          `try { await engine.expectScreenshot(${shotKeyExpr}, ${shotOptsExpr}, ${shotChain}); }`,
          `catch (_shotErr: any) {`,
          `  if (/timeout|waiting.*locator|not found|no element/i.test(String(_shotErr?.message || ''))) {`,
          `    console.warn('[dsl] 区域截图降级为整页截图:', ${shotKeyExpr}, _shotErr?.message);`,
          `    await engine.expectScreenshot(${shotKeyExpr}, ${JSON.stringify({ ...options, fullPage: true })});`,
          `  } else { throw _shotErr; }`,
          `}`,
        ].join(' ');
      }
      return `await engine.expectScreenshot(${shotKeyExpr}, ${shotOptsExpr});${comment}`;
    }
    case 'PAGE_READY': {
      const options = e.options && typeof e.options === 'object' ? e.options : {};
      return `await engine.expectPageReady(${JSON.stringify(options)});${comment}`;
    }
    default:
      return `throw new Error(${q(
        `断言「${type}」已在算子表登记但缺少转译实现: ${e.text || ''} —— 请补齐 toDecorator`,
      )});`;
  }
}

/**
 * 判断一条断言表达的是「页面标题」而不是正文文本。
 *
 * 历史数据（stepDsl.expectation）里没有独立的 title 断言类型：
 * 「校验页面标题包含 EVE」被存成 TEXT_EXIST，且 context 为空 → 投影时默认成
 * body 定位，语义从「标题」漂移成「正文」。这里只在文案明确提到页面标题、
 * 且没有显式元素上下文时才改判，避免影响真正的正文断言。
 */
function isPageTitleAssertion(e: DslExpectation): boolean {
  if (String(e?.ctype || '').toLowerCase() === 'title') return true;
  if (collectHops(e?.context).length) return false;
  const text = `${e?.text || ''}`;
  return /页面\s*标题|网页\s*标题|page\s*title/i.test(text);
}

/**
 * EXPECTED_VALUE：比「元素某个属性/文本」与期望值的关系。
 *
 * 真实数据里出现的组合（ctype | cexpression）：
 *   text  | include / eq       （52 条）
 *   class | include / not.include（15 条）
 * 另留 placeholder / style / index 三个历史维度。
 */
function renderExpectedValue(
  e: DslExpectation,
  val: string,
  valExpr: string,
  chain: string,
  comment: string,
): string {
  const ctype = String(e.ctype || 'text').toLowerCase();
  const { mode, negated } = parseComparison(String(e.cexpression || 'include'));

  switch (ctype) {
    case 'text':
      if (mode === 'eq') {
        return negated
          ? `await engine.expectTextNotEquals(${valExpr}, ${chain});${comment}`
          : `await engine.expectTextEquals(${valExpr}, ${chain});${comment}`;
      }
      return negated
        ? `await engine.expectNotText(${valExpr}, ${chain});${comment}`
        : `await engine.expectText(${valExpr}, ${chain});${comment}`;
    case 'class':
      return negated
        ? `await engine.expectNotClass(${valExpr}, ${chain});${comment}`
        : `await engine.expectClass(${valExpr}, ${chain});${comment}`;
    case 'placeholder':
      return `await engine.expectAttribute(${q('placeholder')}, ${valExpr}, ${chain});${comment}`;
    case 'style':
      return mode === 'eq'
        ? `await engine.expectAttribute(${q('style')}, ${valExpr}, ${chain});${comment}`
        : `await engine.expectAttributeContains(${q('style')}, ${valExpr}, ${chain});${comment}`;
    case 'index': {
      // index + eq：数「文本非空的元素个数」
      const n = Number(val);
      if (!Number.isFinite(n)) {
        return `throw new Error(${q(`EXPECTED_VALUE(ctype=index) 的期望值不是数字: ${val}`)});`;
      }
      return `await engine.expectNonEmptyCount(${n}, ${chain});${comment}`;
    }
    default:
      // 维度未知时不能当成通过 —— 但也不能硬失败：ctype 缺失的历史数据按 text 处理，
      // 明确写了未知维度的才报错。
      if (!e.ctype) {
        return `await engine.expectText(${valExpr}, ${chain});${comment}`;
      }
      return `throw new Error(${q(
        `不支持的 EXPECTED_VALUE 比较维度「${ctype}」: ${e.text || ''} —— 请改用 text/class/placeholder/style/index`,
      )});`;
  }
}

/**
 * EXPECTED__PAGET_VALUE：比页面级属性（历史拼写错误，保留原名）。
 * 真实数据里只有 ctype=url + cexpression=eq。
 */
function renderPageValue(e: DslExpectation, val: string, valExpr: string, comment: string): string {
  const ctype = String(e.ctype || 'url').toLowerCase();
  const { mode, negated } = parseComparison(String(e.cexpression || 'eq'));
  if (ctype === 'url') {
    if (mode === 'eq') {
      return negated
        ? `await engine.expectUrlNotEquals(${valExpr});${comment}`
        : `await engine.expectUrlEquals(${valExpr});${comment}`;
    }
    return negated
      ? `await engine.expectUrlNotContains(${valExpr});${comment}`
      : `await engine.expectUrlContains(${valExpr});${comment}`;
  }
  if (ctype === 'title') {
    return mode === 'eq'
      ? `await engine.expectTitleEquals(${valExpr});${comment}`
      : `await engine.expectTitle(${valExpr});${comment}`;
  }
  return `throw new Error(${q(
    `不支持的页面属性断言维度「${ctype}」: ${e.text || ''} —— 请改用 url/title`,
  )});`;
}

// ─── 值 / 链解析 ─────────────────────────────────────────────────────

/** 合法 JS 标识符：只有合法名才能提升为场景局部变量 */
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** WRITE_GLOBAL 声明的变量名：真实数据放在 value（{type:'CUSTOM', value:'X'}） */
function rawWriteGlobalName(d: DslStep): string {
  const v: any = d?.value;
  if (typeof v === 'string') return v.trim();
  if (v && typeof v === 'object') return String(v.value ?? '').trim();
  if (typeof d?.child === 'string') return d.child.trim();
  return '';
}

/**
 * 扫描全场景，收集 WRITE_GLOBAL 声明的运行时变量名。
 *
 * 只有合法标识符才纳入提升集合；非法名（含 `${}`、空格等）不提升，且任何
 * `${非法名}` 引用会在 valueExpr 处编译期报错，不会退化成字面量假绿。
 */
function collectWriteGlobalVars(dslList: DslStep[]): Set<string> {
  const out = new Set<string>();
  for (const d of Array.isArray(dslList) ? dslList : []) {
    if (String(d?.operation || '') !== 'WRITE_GLOBAL') continue;
    const name = rawWriteGlobalName(d);
    if (name && IDENT_RE.test(name)) out.add(name);
  }
  return out;
}

/** WRITE_GLOBAL 的写入目标（提升变量）名；不可提升时返回空串 */
function writeGlobalVarName(d: DslStep, ctx: RenderCtx): string {
  const name = rawWriteGlobalName(d);
  return name && IDENT_RE.test(name) && ctx.runtimeVars.has(name) ? name : '';
}

/** 已知来源占位符替换：账号占位 + 变量表按名引用（不做严格性校验） */
function interpolateKnown(raw: string, ctx: RenderCtx, stepValue?: DslValue): string {
  const interpolated = String(raw ?? '')
    .replace(/\$\{loginName\}/g, ctx.account?.name ?? '')
    .replace(/\$\{pwd\}/g, ctx.account?.password ?? '');
  return interpolated.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name: string) => {
    const row = (ctx.variableList || []).find((r) => String(r.name) === String(name));
    if (!row) return m;
    const u = buildVariableUrl(row, ctx.env, {}, stepValue);
    return u || m;
  });
}

/** js 模板字面量片段转义（`\`、反引号；`${` 由调用方逐段拼装） */
function escapeTemplate(s: string): string {
  return String(s ?? '').replace(/\\/g, '\\\\').replace(/`/g, '\\`');
}

/**
 * 字符串 → **可执行表达式**（代码发射路径的唯一入口）。
 *
 * 与 resolveValue 的区别：后者面向人话文案（expected），未解析占位符原样保留；
 * 本函数面向生成的脚本源码，必须保证「落到代码里的东西真的能取到值」：
 *   - 已被已知来源（账号/变量表）解析 → 字符串字面量
 *   - 引用场景内 WRITE_GLOBAL 提升的变量 → 裸标识符 / 模板字面量（运行时取值）
 *   - **其余未解析 `${X}` → 编译期硬报错**，绝不静默透传成字面量
 *
 * 第三条是本次假绿的根因防线：未解析值一旦透传，`engine.type(x)` 与编译器补的
 * `engine.expectValue(x)` 会共用同一个字面量，断言天然成立，用例假绿通过。
 */
function stringExpr(raw: string, ctx: RenderCtx, where: string, stepValue?: DslValue): string {
  const interpolated = interpolateKnown(raw, ctx, stepValue);
  const refs = [...interpolated.matchAll(/\$\{([^}]+)\}/g)].map((m) => String(m[1]).trim());
  for (const name of refs) {
    if (ctx.runtimeVars.has(name)) continue;
    throw new Error(
      `未解析的变量引用 \${${name}}（${where}）—— 该名称既不在变量表中，`
      + '也不由本场景内的 WRITE_GLOBAL 写入。跨场景引用不会自动传递，'
      + '请让用例自包含（在变量表配置该名称，或在本场景内先 WRITE_GLOBAL 写入）',
    );
  }
  if (!refs.length) return q(interpolated);

  // 整体就是一个变量引用：直接取运行时值（统一 String 化，匹配标量输入/文案语义）
  const whole = /^\s*\$\{([^}]+)\}\s*$/.exec(interpolated);
  if (whole && ctx.runtimeVars.has(whole[1].trim())) return `String(${whole[1].trim()})`;

  // 内嵌引用 → 模板字面量，逐段转义后拼装
  let body = '';
  let last = 0;
  for (const m of interpolated.matchAll(/\$\{([^}]+)\}/g)) {
    const at = m.index ?? 0;
    body += escapeTemplate(interpolated.slice(last, at));
    body += '${String(' + String(m[1]).trim() + ')}';
    last = at + m[0].length;
  }
  body += escapeTemplate(interpolated.slice(last));
  return '`' + body + '`';
}

/** DSL 值 → 可执行表达式（字符串字面量 或 运行时变量引用） */
function valueExpr(v: DslValue, ctx: RenderCtx, where: string): string {
  if (v === null || v === undefined) return q('');
  if (typeof v === 'number') return q(String(v));
  if (typeof v === 'string') return stringExpr(v, ctx, where, v);
  const raw = String((v as any).value ?? '');
  if ((v as any).type === 'VARIABLE') {
    const row = ctx.variableList.find((r) => Number(r.id) === Number(raw));
    if (!row) return q('');
    return q(buildVariableUrl(row, ctx.env, {}, v));
  }
  return stringExpr(raw, ctx, where, v);
}

/**
 * 已解析字符串 → 代码字面量（纵深防御）。
 *
 * 用于「已经过 variableList / 账号插值、但不再走运行时变量表」的发射点
 * （WAIT_RESPONSE 的 URL 片段、元素就绪门选择器、截图基线 key 等）。
 * 若仍残留 `${X}`，说明该引用无处取值 —— 落到代码里只会变成永远匹配不到的字面量，
 * 宁可编译期报错，也不要生成一个静默失败/静默假绿的步骤。
 */
function codeLiteral(s: string, where: string): string {
  const refs = [...String(s ?? '').matchAll(/\$\{([^}]+)\}/g)].map((m) => String(m[1]).trim());
  if (refs.length) {
    throw new Error(
      `未解析的变量引用 \${${refs[0]}}（${where}）—— 该名称不在变量表中，`
      + '也不是本场景 WRITE_GLOBAL 可写入的位置（仅 INPUT_ELEMENT 等值的来源支持运行时变量）',
    );
  }
  return q(String(s ?? ''));
}

/** 变量表达式 → 人话文案（expected 用）：运行时变量显示为「变量「X」」 */
function describeValue(v: DslValue, ctx: RenderCtx): string {
  const raw = typeof v === 'object' && v !== null ? String((v as any).value ?? '') : String(v ?? '');
  const whole = /^\s*\$\{([^}]+)\}\s*$/.exec(raw);
  if (whole && ctx.runtimeVars.has(whole[1].trim())) return `运行时变量「${whole[1].trim()}」`;
  return resolveValue(v, ctx) || raw;
}

/**
 * OPEN_PAGE 目标页面解析（三级）：
 *  1) 步骤自带 value → 直接解析
 *  2) value 缺失（平台存在大量 value=NULL 的「页面向导」步骤）→ 按步骤文案关键词
 *     匹配变量表中的页面模板，并做 ${key} 参数替换
 *  3) 仍无解 → 返回空，由调用方生成显式报错（避免空白页导致后续步骤集体超时）
 */
function resolveOpenPage(d: DslStep, ctx: RenderCtx): { url: string; via: string } {
  const direct = resolveValue(d.value, ctx);
  if (/^https?:\/\//i.test(direct)) return { url: direct, via: 'value' };

  const text = String(d.text || '');
  if (text) {
    const row = pickVariableByStepText(text, ctx.variableList);
    if (row) {
      const url = buildVariableUrl(row, ctx.env, textOverrides(text), d.value);
      if (/^https?:\/\//i.test(url)) return { url, via: `文案匹配变量「${row.name}」` };
    }
  }
  return { url: '', via: '' };
}

/**
 * 步骤文案关键词 → 变量表页面名片段。
 * 顺序敏感：更具体的模式必须排在前面。
 *
 * ⚠️ 这张表是页面模板的**启发式兜底**，只在 DSL 没有显式绑定页面变量时生效。
 * 新增页面时优先在可视化编辑器里显式绑定变量，而不是往这里加关键词。
 */
const PAGE_KEYWORD_MAP: Array<[RegExp, string]> = [
  [/数据准备数据集.*(编辑|模型编辑)|数据集.*编辑页|数据集编辑页/, '数据准备数据集-编辑页'],
  [/数据准备数据集.*预览|数据集.*预览/, '数据准备数据集-预览页'],
  [/天策业务门户|业务门户/, '天策业务门户'],
  [/天策个人门户|个人门户/, '天策个人门户'],
  [/看板洞察|洞察/, '看板洞察页面'],
  [/看板编辑|看板.*编辑|编辑页|编辑态/, '看板编辑页'],
  [/看板预览|看板.*预览|预览页|预览态/, '看板预览页'],
  [/智能应用管理/, '智能应用管理页面'],
  [/Agent\s*编辑/, 'Agent编辑页'],
  [/Agent\s*体验/, 'Agent体验页'],
  [/天玑/, '天玑主页'],
  [/KwaiBook\s*管理/, 'KwaiBook管理页'],
  [/KwaiBook\s*编辑/, 'KwaiBook编辑页'],
  [/KwaiBook\s*独立/, 'KwaiBook独立页'],
  [/KwaiBook/, 'KwaiBook首页'],
  [/看板列表|可视化看板列表|可视化首页|看板管理|我的看板/, '可视化首页'],
  [/移动端看板/, '移动端看板'],
  [/大屏/, '大屏'],
  [/组件市场/, '组件市场'],
  [/指标取数/, '指标取数'],
  [/SQL\s*取数|自助取数/, 'SQL取数'],
  [/取数/, '取数'],
  [/多维分析|多维|olap/i, '多维'],
  [/数据准备数据集|数据集管理/, '数据准备数据集'],
  [/数据集/, '数据集'],
  [/数据接入/, '数据接入'],
  [/KIM\s*推送|推送页面|推送/, '推送'],
  [/活动页面|可视化-活动|新建活动/, '活动'],
  [/数据应用/, '数据应用'],
  [/门户/, '门户'],
  [/KwaiBI\s*首页|KwaiBI首页/, 'KwaiBI首页'],
  [/KwaiData/, 'KwaiData首页'],
  [/[（(]\s*\d+\s*\/\s*\d+\s*[)）]/, '看板预览页'],
];

/** 文案中的参数覆盖值：`key=value` + `（dashboardId/sheetId）` 定位对 */
function textOverrides(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const pair = /[（(]\s*(\d+)\s*\/\s*(\d+)\s*(?:\/\s*([^)）]*))?[)）]/.exec(text);
  if (pair) {
    out.dashboardId = pair[1];
    out.sheetId = pair[2];
  }
  const re = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([A-Za-z0-9_\-.:/]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out[m[1]] = m[2];
  return out;
}

/** 按步骤文案挑选变量表中的页面模板（同区域优先） */
function pickVariableByStepText(text: string, variableList: DslVariableRow[]): DslVariableRow | null {
  if (!Array.isArray(variableList) || !variableList.length) return null;
  const wantOversea = /海外|\bsgp\b/i.test(text);
  for (const [re, phrase] of PAGE_KEYWORD_MAP) {
    if (!re.test(text)) continue;
    const cands = variableList.filter((r) => typeof r.name === 'string' && String(r.name).includes(phrase));
    if (!cands.length) continue;
    const sameRegion = cands.filter((r) => (wantOversea ? /海外/.test(String(r.name)) : !/海外/.test(String(r.name))));
    const pool = sameRegion.length ? sameRegion : cands;
    const domestic = pool.filter((r) => /国内/.test(String(r.name)));
    const pickFrom = domestic.length ? domestic : pool;
    return pickFrom.slice().sort((a, b) => String(a.name).length - String(b.name).length)[0];
  }
  return null;
}

/** 变量行 → 目标 URL（按环境列取值 + 占位符替换） */
function buildVariableUrl(
  row: DslVariableRow,
  env: string,
  overrides: Record<string, string>,
  stepValue: DslValue,
): string {
  const raw = pickVariableValue(row, env);
  const kv = new Map<string, string>();
  for (const item of row.variable || []) {
    if (item && item.key !== undefined) kv.set(String(item.key), String(item.value ?? ''));
  }
  const stepVar = stepValue && typeof stepValue === 'object' ? stepValue.variable : undefined;
  for (const item of stepVar || []) {
    if (item && item.key !== undefined) kv.set(String(item.key), String(item.value ?? ''));
  }
  for (const [k, v] of Object.entries(overrides || {})) kv.set(k, v);
  let url = String(raw ?? '').replace(/\$\{([^}]+)}/g, (m, k: string) =>
    kv.has(k) ? String(kv.get(k)) : m,
  );
  // 模板把 id 写成字面量查询参数时 ${key} 替换无效，需直接改写同名查询参数
  for (const [k, v] of kv) {
    if (!v || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(k)) continue;
    const re = new RegExp(`([?&])${k}=[^&#]*`);
    if (re.test(url)) url = url.replace(re, `$1${k}=${v}`);
  }
  return url;
}

/**
 * 变量行取值（按环境列）。
 *
 * 老系统语义是 `row[env]` 直取，但平台数据里存在两类情况必须兼容：
 *  1) env 列填的是占位值（如 test 列 = "1"，表示该环境未单独配置）→ 回退真实地址列
 *  2) 地址列含 `${shareId}` 等占位符 → 交给调用方做变量替换
 */
function pickVariableValue(row: DslVariableRow, env: string): string {
  const cols = [env, 'test', 'online', 'rc', 'pre'];
  const isUrl = (x: any) => typeof x === 'string' && /^https?:\/\//i.test(x.trim());
  const isPlaceholder = (x: any) => /^(1|0|true|false)$/i.test(String(x ?? '').trim());
  for (const c of cols) if (isUrl(row[c])) return String(row[c]);
  for (const c of cols) {
    const val = row[c];
    if (typeof val === 'string' && val.trim() && !isPlaceholder(val)) return val;
  }
  return String(row[env] ?? '');
}

/**
 * DSL value → 字面量（**仅用于人话文案 / expected**）。
 *
 * CUSTOM 插值账号占位 + 按变量名引用变量表；VARIABLE 查变量表取环境列。
 * ⚠ 未命中时保留 `${X}` 原样，便于作者在报告里看见未解析引用。
 * **代码发射路径禁止调用本函数** —— 那里未解析引用必须编译期报错（见 stringExpr）。
 */
function resolveValue(v: DslValue, ctx: RenderCtx): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string' || typeof v === 'number') return String(v);
  const raw = String(v.value ?? '');
  if (v.type === 'VARIABLE') {
    const row = ctx.variableList.find((r) => Number(r.id) === Number(raw));
    if (!row) return '';
    return buildVariableUrl(row, ctx.env, {}, v);
  }
  // CUSTOM：插值账号占位 + 按变量名引用变量表
  return interpolateKnown(raw, ctx, v);
}

/** 断言取期望值：VARIABLE 优先查 id，其次按 name（历史数据两种都存过） */
function resolveExpectationValue(e: DslExpectation, ctx: RenderCtx): string {
  const v = e.value;
  if (v && typeof v === 'object' && v.type === 'VARIABLE') {
    const raw = String(v.value ?? '');
    const byId = ctx.variableList.find((r) => Number(r.id) === Number(raw));
    const byName = byId || ctx.variableList.find((r) => String(r.name) === raw);
    if (byName) return pickVariableValue(byName, ctx.env) || raw;
  }
  return resolveValue(v, ctx);
}

/**
 * 断言期望值 → 可执行表达式。
 *
 * 与 resolveExpectationValue 同源同序（VARIABLE 优先 id、再按 name），只是末尾
 * 从「字面量」改为「表达式」：未解析的 `${X}` 在这里编译期报错，而不是渲染成
 * 与输入值相同的字面量，避免 `type(x); expectValue(x)` 自证假绿。
 */
function expectationValueExpr(e: DslExpectation, ctx: RenderCtx): string {
  const v = e.value;
  if (v && typeof v === 'object' && v.type === 'VARIABLE') {
    const raw = String(v.value ?? '');
    const byId = ctx.variableList.find((r) => Number(r.id) === Number(raw));
    const byName = byId || ctx.variableList.find((r) => String(r.name) === raw);
    // 变量表命中 → 生成期固化为字面量（与 resolveExpectationValue 一致）
    if (byName) return q(pickVariableValue(byName, ctx.env) || raw);
  }
  return valueExpr(v, ctx, `断言「${e.text || e.type || ''}」的期望值`);
}

/**
 * context 多跳 → C(...) 链表达式。
 *
 * 跳值同样要过变量解析：定位链里的 `${X}`（如「包含 DashboardName 的行」）
 * 若不解析会变成字面量选择器，必然匹配不到任何元素。这里统一走 stringExpr，
 * 未解析引用同样编译期报错。
 */
function chainExpr(context: DslHop[] | undefined, ctx: RenderCtx): string {
  const hops = collectHops(context);
  if (!hops.length) return `C({ type: 'selector', value: 'body' })`;
  return `C(${hops.map(h => `{ type: ${q(h.type)}, value: ${stringExpr(h.value, ctx, `定位链 ${h.type}`)}${h.index !== undefined ? `, index: ${h.index}` : ''} }`).join(', ')})`;
}

/** 同 chainExpr，但无有效跳时返回 ''（截图对比：无上下文 = 整页截图） */
function chainExprOrNull(context: DslHop[] | undefined, ctx: RenderCtx, metadata?: { scope?: string; portalKind?: string; interaction?: string }): string {
  const hops = collectHops(context);
  if (!hops.length) return '';
  const meta = metadata ? `, { __locatorMeta: true, scope: ${q(metadata.scope || '')}, portalKind: ${q(metadata.portalKind || '')}, interaction: ${q(metadata.interaction || '')} }` : '';
  return `C(${hops.map(h => `{ type: ${q(h.type)}, value: ${stringExpr(h.value, ctx, `定位链 ${h.type}`)}${h.index !== undefined ? `, index: ${h.index}` : ''} }`).join(', ')}${meta})`;
}

/**
 * 子动作继承父步骤的 iframe 上下文。
 *
 * children 建模只保存「行内元素」这一跳，iframe 信息在父 context 上。
 * 子动作若自己不带 iframe-url，解析时会退到主文档，行内控件必然找不到。
 */
function inheritFrameHops(
  childContext: DslHop[] | undefined,
  parentContext: DslHop[] | undefined,
): DslHop[] | undefined {
  const child = Array.isArray(childContext) ? childContext : [];
  if (!child.length) return childContext;
  if (child.some((h) => String(h?.type || '') === 'iframe-url')) return child;
  const frames = (Array.isArray(parentContext) ? parentContext : [])
    .filter((h) => String(h?.type || '') === 'iframe-url');
  return frames.length ? [...frames, ...child] : child;
}

/**
 * MOVE_ELEMENT 的「行内断言」收敛。
 *
 * 平台录制时把行内元素（复选框、icon）存成了只有一跳 class 的断言，
 * 语义上是「这一行里有没有它」，但运行时若按全页求值，其它行的同名元素
 * 会让 ELEMENT_NOT_EXIST 永远为假。这里把这类断言锚定到当前步骤的定位链。
 * 只处理「单跳 class」这一种形态，带 selector/includes 锚点的断言保持原样。
 */
function scopeHoverAssertion(e: DslExpectation, stepContext: DslHop[] | undefined): DslExpectation {
  const type = String(e?.type || '');
  if (type !== 'ELEMENT_EXIST' && type !== 'ELEMENT_NOT_EXIST') return e;
  const context = Array.isArray(e?.context) ? e.context : [];
  const singleClass = context.length === 1 && String(context[0]?.type || '') === 'class';
  const stepHops = Array.isArray(stepContext) ? stepContext : [];
  if (!singleClass || !stepHops.length) return e;
  return { ...e, context: [...stepHops, ...context] };
}

interface CollectedHop {
  type: string;
  value: string;
  index?: number;
}

/**
 * 历史 DSL 兼容映射（旧 → 新）。
 *
 * 平台里几百条用例的定位链是在旧版 UI 上录制的。AUT 改版后旧选择器/文案直接
 * 从 DOM 消失，用例会在「确定」之后的空态断言上失败，而这类失败和业务逻辑
 * 无关。投影期做等价映射，能让存量 DSL 继续可执行，同时保持断言语义不变：
 *   - `.c-widget-placeholder-text-name` 被 `.c-widget-placeholder` 取代；
 *   - 空态文案由「开始创建图表吧」改为「手动快速添加」。
 *
 * 只做单向映射，不做模糊匹配；映射命中会打一条 debug 日志，便于后续把这些
 * 用例的源 DSL 正式迁移掉。
 */
const LEGACY_SELECTOR_REWRITES: Record<string, string> = {
  '.c-widget-placeholder-text-name': '.c-widget-placeholder',
};

const LEGACY_TEXT_REWRITES: Record<string, string> = {
  开始创建图表吧: '手动快速添加',
};

/**
 * 老录制器把「取第 N 个」写进 selector 的 jQuery 伪类 `:nth(N)`（0-based）。
 * 该伪类不是合法 CSS：Playwright locator() 会直接抛 SyntaxError，Cypress
 * querySelectorAll 吞异常返回空集 —— 两条路都会让确定性步骤落空、退化成
 * Agent Re-Act 兜底。抽取出来转成平台统一的 1-based `hop.index`，复用既有
 * 的 `.nth(index-1)` 收敛语义，无需改库里的存量 DSL。
 *
 * 只处理「CSS 段 + 单个尾部 :nth(N)」这种录制器形态；复杂复合选择器里嵌
 * :nth() 的交给运行时 hopToCss 的正则兜底，避免误切 `:not()` 等内容。
 */
function normalizeJqueryNth(hop: CollectedHop): CollectedHop {
  if (hop.type !== 'selector' && hop.type !== 'class' && hop.type !== 'shadow-dom') return hop;
  const m = hop.value.match(/^(.*?):nth\(\s*(\d+)\s*\)\s*$/i);
  if (!m) return hop;
  const css = m[1].trim();
  const n = Number(m[2]);
  if (!css || !Number.isInteger(n) || n < 0) return hop;
  const next: CollectedHop = { ...hop, value: css, index: n + 1 };
  console.warn(`[dsl] 兼容 jQuery 伪类「${hop.value}」→ selector「${css}」+ index ${next.index}`);
  return next;
}

function normalizeLegacyHop(hop: CollectedHop): CollectedHop {
  if (hop.type === 'selector') {
    const raw = hop.value.trim();
    const next = LEGACY_SELECTOR_REWRITES[raw] || rewriteClassnameAttr(raw);
    if (next && next !== hop.value) {
      console.warn(`[dsl] 兼容映射旧选择器「${hop.value}」→「${next}」`);
      return normalizeJqueryNth({ ...hop, value: next });
    }
    return normalizeJqueryNth(hop);
  }
  if (hop.type === 'includes' || hop.type === 'text') {
    const next = rewriteLegacyCopy(hop.value);
    if (next !== hop.value) console.warn(`[dsl] 兼容映射旧文案「${hop.value}」→「${next}」`);
    return next !== hop.value ? { ...hop, value: next } : hop;
  }
  return normalizeJqueryNth(hop);
}

/**
 * 录制器把 class 选择器写成了属性选择器：`[classname="field-metric-tree"]`。
 * `classname` 不是真实属性，浏览器永远匹配不到；修正为 `.field-metric-tree`
 * （多 class 用空格分隔时逐个加点）。
 */
function rewriteClassnameAttr(selector: string): string {
  const m = selector.match(/^\[\s*classname\s*=\s*["']([^"']+)["']\s*\]$/);
  if (!m) return selector;
  return m[1].trim().split(/\s+/).filter(Boolean).map((c) => `.${c.replace(/^\.+/, '')}`).join('');
}

/**
 * 把旧文案替换为新文案（支持「xxx 开始创建图表吧 yyy」这类嵌在长句里的标签）。
 * 断言文案、注释、期望描述都走这里，避免评测 Agent 拿着已下线的文案判定失败。
 */
function rewriteLegacyCopy(text: string): string {
  let out = String(text ?? '');
  for (const [from, to] of Object.entries(LEGACY_TEXT_REWRITES)) {
    if (out.includes(from)) out = out.split(from).join(to);
  }
  return out;
}

/**
 * 归一化定位跳。
 *
 * `source` 跳是**元素库引用**（context: [{ type:'source', value: <elementId> }]），
 * 需要查 element 表才能拿到真实 selector —— 那是 IO，按分层约定由装载器预先
 * 解析成 selector/class 跳。这里如果还看到 source，说明装载器漏解析了：
 * 直接抛错，而不是把它当作空定位静默退化成 body（那会让点击打到整页元素上）。
 */
function collectHops(context: DslHop[] | undefined): CollectedHop[] {
  const out: CollectedHop[] = [];
  for (const h of Array.isArray(context) ? context : []) {
    const type = String(h?.type || '');
    const value = String(h?.value ?? h?.selector ?? '');
    if (type === 'source') {
      throw new Error(
        `定位链里的元素库引用（type=source, value=${value}）未被解析成 locator`
        + ' —— 装载器需要先把 source 跳展开成 selector/class 跳再交给生成器',
      );
    }
    if (type === 'javascript') continue; // 仅 WRITE_GLOBAL 用，不参与元素定位
    if (type === '' || value === '') continue;
    const idx = h?.index;
    const hasIdx = idx !== undefined && idx !== null && Number(idx) > 0;
    const hop: CollectedHop = hasIdx ? { type, value, index: Number(idx) } : { type, value };
    out.push(normalizeLegacyHop(hop));
  }
  return out;
}

/**
 * 拖拽源链归一化：录制器常见的「父容器 → 文本 → 列表项」链会把列表项限制在
 * 文本叶节点后代内，导致确定性定位落空。同用例里可稳定命中的点击链是
 * 「列表项 → 文本/includes」，拖拽源也应优先使用该形态。
 */
function normalizeDragSource(context: DslHop[] | undefined): DslHop[] | undefined {
  const hops = Array.isArray(context) ? context : [];
  if (hops.length < 2) return context;
  const prev = hops[hops.length - 2];
  const tail = hops[hops.length - 1];
  const isListItemTail = String(tail?.value ?? '') === '[data-e2e-name="列表项"]';
  const isTextHop = String(prev?.type || '') === 'includes' || String(prev?.type || '') === 'text';
  if (isListItemTail && isTextHop) return [tail, prev];
  return context;
}

/** 截图基线 key 兜底：步骤文案 → 稳定 key（同步骤重复生成不变） */
function sanitizeShotKey(text: string): string {
  return String(text || 'shot').replace(/[^a-zA-Z0-9\u4e00-\u9fff]/g, '_').slice(0, 40);
}

/** step.wait 数组 → engine.wait 语句 */
function waitExprs(d: DslStep): string[] {
  const out: string[] = [];
  for (const w of d?.wait || []) {
    const ms = Number(w?.value ?? 0);
    if (ms > 0) out.push(`await engine.wait(${ms});`);
  }
  return out;
}

function waitMs(d: DslStep): number {
  const v = d?.value;
  const n = Number(typeof v === 'object' && v !== null ? (v as any).value : v ?? 0);
  if (n > 0) return n;
  for (const w of d?.wait || []) {
    const m = Number(w?.value ?? 0);
    if (m > 0) return m;
  }
  return 0;
}

/** WAIT_RESPONSE 选项对象字面量（含前导逗号；无选项时返回空串） */
function waitResponseOptions(d: DslStep): string {
  const w: any = d?.wait && !Array.isArray(d.wait) ? d.wait : {};
  const opts: string[] = [];
  if (Number(w.timeout) > 0) opts.push(`timeout: ${Number(w.timeout)}`);
  if (w.method) opts.push(`method: ${q(String(w.method))}`);
  if (Array.isArray(w.status) && w.status.length) {
    opts.push(`status: [${w.status.map((x: any) => Number(x)).filter(Number.isFinite).join(', ')}]`);
  }
  if (w.required === true) opts.push(`required: true`);
  if (Number(w.afterMs) > 0) opts.push(`afterMs: ${Number(w.afterMs)}`);
  return opts.length ? `, { ${opts.join(', ')} }` : '';
}

/** context 中第一个 type=selector 跳的值（元素就绪门真检测用） */
function firstContextSelector(context: DslHop[] | undefined): string {
  for (const h of Array.isArray(context) ? context : []) {
    if (String(h?.type || '') === 'selector') {
      const v = String(h?.value ?? h?.selector ?? '').trim();
      if (v) return v;
    }
  }
  return '';
}

function firstHopOfType(context: DslHop[] | undefined, type: string): DslHop | undefined {
  return (Array.isArray(context) ? context : []).find((h) => String(h?.type || '') === type);
}

/** 字符串字面量（保证生成代码语法安全） */
function q(s: string): string {
  return JSON.stringify(String(s ?? ''));
}
