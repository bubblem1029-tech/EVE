import { readAut, type RefererLookup } from '../page-agent/page-evidence.js';
/**
 * keveGoal — Cypress 版的唯一操作原语
 *
 * 与 Playwright 的 keveGoal fixture（core/keve-test.ts）**语义同构**：
 *   - 记录 goal 元数据到 sceneGoalsMap（报告归因用）
 *   - fn 前 / fn 后各截一张图，落盘后写进 attachment
 *   - fn 成功/失败都进入 Agent Re-Act，由观察真实页面后给最终结论；
 *     仅截图差异超阈值、环境阻断这两类确定性事实短路
 *   - 产物是 `keveGoalResult` attachment，字段与 Playwright 完全一致
 *
 * 唯一的实现差异：截图与落盘必须经 HTTP 桥（cy.task 在 async cy.then 内不可 await）。
 * 所以这里不 import 任何 Node 模块，也不 import @playwright/test。
 */

import { sceneGoalsMap, type KeveGoalMeta } from '../core/decorator/keve-registry.js';
import { keveAspect } from '../core/decorator/keve-aspect.js';
import { isAssertionFailure, isEnvironmentBlockedError, isSsoRedirectUrl, deriveActionConclusion } from '../core/judge/goal-heuristics.js';
import { beginGoalShotDiffCapture, drainGoalShotDiff, isGoalShotDiffCaptureActive } from './shotBuffer.js';
import { addAttachment, addLog, encodeAttachmentBody, nextGoalOrder, requireTestState } from './state.js';
import type { CypressEngine } from './adapter.js';
import type { RuntimeDiagnostics } from '../page-agent/diagnostics.js';

export interface KeveGoalCallOptions {
  precondition?: string;
  step: string;
  expected: string;
  /**
   * 该 goal 的预期是否已被 fn 内的可执行断言完全覆盖。
   *
   * 由 DSL 编译器在「步骤无显式断言、但编译器补了确定性断言」时置为 true。
   * 置位后 fn 无异常即等价于 expected 达成，无需再进 Agent Re-Act ——
   * 否则 Agent 会按字面把「输入」理解为「把表单填完」，越界操作直到撞上
   * 步数上限，把一步已成功的动作判成失败。
   */
  deterministic?: boolean;
  /** 编译器记录的点击目标文案，供 Agent 校验「没有点错替代元素」 */
  clickTarget?: string;
}

/** agent Re-Act 的结果（P0-3 接入；未接入时由 fn 结果直接判定） */
export interface CyGoalExploreResult {
  expectedMet: boolean;
  conclusion?: 'pass' | 'fail' | 'blocked';
  actions?: any[];
  finalSnapshot?: string;
  agentScreenshots?: string[];
  diagnosticHints?: string[];
  /** 运行诊断：性能、网络、浏览器错误与质量信号 */
  diagnostics?: RuntimeDiagnostics;
}

export type CyGoalExplorer = (
  options: KeveGoalCallOptions,
  ctx: {
    fnSource?: string;
    fnError?: string;
    goalScreenshotBefore?: string;
    fnAfterScreenshot?: string;
    /** 当前 spec 文件路径（探索器记录上下文用，可为空） */
    specFilePath?: string;
    testTitle?: string;
  },
) => Promise<CyGoalExploreResult | undefined>;

/** 由引擎入口注册的探索器（P0-3：Cypress 侧 AI Re-Act） */
let explorer: CyGoalExplorer | null = null;
export function setCyGoalExplorer(fn: CyGoalExplorer | null): void {
  explorer = fn;
}

export type CyKeveGoal = (options: KeveGoalCallOptions, fn?: () => Promise<any>) => Promise<any>;

/** 与 Playwright captureScreenshot 的 safeName 规则保持一致，保证两端截图文件名同形。 */
function safeStepName(step: string): string {
  return String(step || 'step').replace(/[^a-zA-Z0-9一-鿿]/g, '_').slice(0, 30);
}

/**
 * 不改变 UI 的步骤：等待/休眠，以及变量读写。
 *
 * 这类步骤前后画面必然一致，截图只会增加报告体积；跳过采集后由 bridge
 * 用相邻步骤的截图补齐格子，不影响报告可读性。
 */
function isNonVisualStep(step: string): boolean {
  const text = String(step || '').trim();
  if (!text) return false;
  if (/^(等待|休眠|暂停|延时|sleep|wait|delay)/i.test(text)) return true;
  return /^(写入|设置|赋值|存储|读取|获取|set|get|write|read).*(变量|variable)\s*$/i.test(text);
}

/**
 * 同时输出到 Cypress 控制台与用例日志缓冲。
 *
 * spec 内的 console.log 只留在浏览器控制台，不会进 Node 进程输出，因此
 * Playwright 报告中那条 `[keveGoal]` stdout 轨迹在 Cypress 下会整段缺失。
 * 这里双写，让 stdout 字段两端同构。
 */
function logLine(line: string): void {
  console.log(line);
  addLog(line);
}

/**
 * Cypress 命令面板里的一个 keveGoal 步骤条目。
 *
 * 新链路整条用例跑在 `cy.then(async () => …)` 内、内部零 cy 命令，
 * 命令面板因此只剩网络请求，执行中无法判断进度。这里用 `Cypress.log()`
 * 为每个 goal 手动投影一行「步骤N：xxx」，恢复旧链路的面板可读性。
 *
 * 面板投影是纯可观测性增强：任何一步失败都只降级告警，绝不改变用例结论。
 */
interface CyPanelLog {
  set(key: string, value: any): void;
  get(key: string): any;
  error(err: Error): void;
  end(): void;
}

function openGoalPanelLog(order: number, step: string): CyPanelLog | null {
  // keveGoal 同源实现也被非 Cypress 宿主引用，必须显式探测运行时能力。
  const cypress = (globalThis as any).Cypress;
  if (typeof cypress?.log !== 'function') return null;
  try {
    return cypress.log({
      name: 'keveGoal',
      // order 从 0 起算，展示与旧链路一致从「步骤1」开始。
      displayName: `步骤${order + 1}`,
      message: step,
    }) || null;
  } catch (err: any) {
    console.warn(`[keveGoal] 步骤面板日志创建失败（不影响执行）：${err?.message || err}`);
    return null;
  }
}

function closeGoalPanelLog(log: CyPanelLog | null, success: boolean, errorMessage?: string): void {
  if (!log) return;
  try {
    // 失败态必须走 log.error()：实测 set('state','failed') 会被 end() 重置回 passed。
    // 成功态不手写 ✅/❌，交给 Cypress 原生状态染色。
    if (!success) log.error(new Error(errorMessage || 'keveGoal failed'));
    log.end();
  } catch (err: any) {
    console.warn(`[keveGoal] 步骤面板日志收敛失败（不影响执行）：${err?.message || err}`);
  }
}

/**
 * 面板单行承载有限：长错误折叠空白并截断，避免一次失败把后续步骤刷出视口。
 *
 * 折叠空白是必须的 —— 面板实测会把 message 里的 `\n` 折叠成空格，
 * 这里显式做一遍，保证 stdout / 报告 / 面板三处文本一致。
 */
function clip(text: string, max = 220): string {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

interface GoalFailureInput {
  fnError?: string;
  fnBlocked: boolean;
  shotDiff: boolean;
  /** fn 抛的是确定性断言（isAssertionFailure），而非定位/运行时错误 */
  assertion: boolean;
  /** fn 断言失败但 Agent 判了 pass，被确定性规则覆盖 */
  overriddenByFn: boolean;
  /** Agent 自己写的收尾结论（done 动作的 text） */
  agentText?: string;
}

/**
 * 把失败归因拆成「实际」与「判定」两段，供面板详情行与 errorMessage 复用。
 *
 * 面板实测限制（见方案文档第十节）：
 *  - message 里的 `\n` 会被折叠成空格 → 多字段必须用显式分隔符连接；
 *  - `consoleProps` 不会展开、点击也不渲染 → 信息必须直接可见，不能藏起来。
 * 因此这里只产出可直接铺在面板上的单段文本，不做多行排版。
 */
function describeGoalFailure(input: GoalFailureInput): { actual: string; verdict: string } {
  const actual = input.fnBlocked
    ? `环境阻断 — ${clip(input.fnError || '未知环境错误')}`
    : input.shotDiff
      ? `截图差异超阈值 — ${clip(input.fnError || '未知差异')}`
      : input.fnError
        ? `${input.assertion ? 'fn 断言未通过' : 'fn 执行报错'} — ${clip(input.fnError)}`
        : 'Agent Re-Act 结束后仍未达到预期';

  const judge = input.fnBlocked
    ? 'blocked · 环境错误，跳过 Agent Re-Act'
    : input.overriddenByFn
      ? 'fail · fn 断言覆盖 Agent 的 PASS'
      : input.fnError
        ? input.assertion
          ? 'fail · fn 断言未通过'
          : 'fail · fn 报错后 Agent 仍未达成'
        : 'fail · Agent Re-Act 未达成预期';

  // 用「自述」而非「结论」：Agent 判 pass 却因 fn 断言被判 fail 时，
  // 这句话与最终判定可能相反，如实呈现才能暴露冲突，而不是掩盖它。
  const verdict = input.agentText
    ? `${judge}（Agent 自述：${clip(input.agentText, 120)}）`
    : judge;

  return { actual, verdict };
}

/**
 * 失败步骤在红色主行之后追加一条详情行。
 *
 * 独立成条而非塞进主行 message：实测详情条不继承红色，天然是「详情位」的
 * 视觉层次，且主行保持「步骤N + 动作」的整洁形态，长文案不会污染步骤列表。
 */
function appendGoalFailurePanelLine(order: number, detail: string): void {
  const cypress = (globalThis as any).Cypress;
  if (typeof cypress?.log !== 'function') return;
  try {
    cypress.log({
      name: 'keveGoal',
      displayName: `↳ 步骤${order + 1} 失败原因`,
      // 不重复步骤文案：主行已显示「步骤N + 动作」，displayName 也带了步骤号，
      // 详情行只承载「期望 / 实际 / 判定」三段，避免同样的信息占两倍行高。
      message: detail,
    });
  } catch (err: any) {
    console.warn(`[keveGoal] 步骤面板失败详情写入失败（不影响执行）：${err?.message || err}`);
  }
}

export function createCyKeveGoal(engine: CypressEngine, referer?: RefererLookup): CyKeveGoal {
  return async (options, fn) => {
    const state = requireTestState();
    const startedEvidence = Date.now();
    const order = nextGoalOrder();
    const panelLog = openGoalPanelLog(order, options.step);
    const goalMeta: KeveGoalMeta = {
      precondition: options.precondition,
      step: options.step,
      expected: options.expected,
      order,
    };
    if (!sceneGoalsMap.has(state.title)) sceneGoalsMap.set(state.title, []);
    sceneGoalsMap.get(state.title)!.push(goalMeta);

    const ctx: any = {
      // Cypress 下没有 Playwright Page；探索层用 engine.rawPage() 拿 CDP 驱动
      page: engine.rawPage(),
      engine,
      step: options.step,
      expected: options.expected,
      precondition: options.precondition,
      order,
      testTitle: state.title,
      specFilePath: state.file,
    };
    await keveAspect.runPhase('before', ctx);

    // ── goal-before 截图（动作发生前的页面原始状态） ──
    const nonVisualStep = isNonVisualStep(options.step);
    let goalScreenshotBefore = '';
    if (!nonVisualStep) {
      try {
        goalScreenshotBefore = await engine.captureArtifact(`goal-before-${order}-${safeStepName(options.step)}`);
      } catch { /* 截图非关键路径 */ }
    }

    let fnError: string | undefined;
    let fnErrorRaw: any;
    let fnResult: any;
    let fnBlocked = false;
    const fnSource = fn?.toString() || undefined;

    const owned = !isGoalShotDiffCaptureActive();
    if (owned) beginGoalShotDiffCapture();
    if (fn) {
      try {
        fnResult = await fn();
        logLine(`[keveGoal] "${options.step}" fn executed`);
      } catch (err: any) {
        fnError = err?.message || String(err);
        fnErrorRaw = err;
        fnBlocked = isEnvironmentBlockedError(err);
        logLine(`[keveGoal] "${options.step}" fn error: ${fnError}`);
        // 页面级权限阻断：fn 报的是定位失败，根因是访问被拒 → 按 blocked 归因
        if (!fnBlocked && fnError) {
          try {
            const blockedUrl = await engine.currentUrl();
            if (/\/forbidden|\/unauthorized|\/403|\/no-permission/i.test(blockedUrl)) {
              fnBlocked = true;
              fnError = `页面访问被阻断（当前 URL=${blockedUrl}），目标元素未渲染 — 权限或数据问题，非用例缺陷`;
            }
          } catch { /* URL 读不到则保持原错误 */ }
        }
      }
    }
    const shotDiffs = owned ? drainGoalShotDiff() : [];

    // ── fn-after 截图（执行后的页面状态） ──
    let fnAfterScreenshot = '';
    if (fn && !nonVisualStep) {
      try {
        // 失败现场必须保留：force 跳过去重，避免与 before 近似而丢掉证据
        fnAfterScreenshot = await engine.captureArtifact(
          `goal-after-fn-${order}-${safeStepName(options.step)}`,
          { force: Boolean(fnError) },
        );
      } catch { /* 非关键 */ }
    }

    // ── 判定 ──
    let reactResult: CyGoalExploreResult;
    if (!fnBlocked) {
      try {
        const currentUrl = await engine.currentUrl();
        if (isSsoRedirectUrl(currentUrl)) {
          fnBlocked = true;
          fnError = `页面被重定向到SSO统一认证登录页（${currentUrl}），无法访问目标页面`;
          console.log(`[keveGoal] 🚫 "${options.step}" BLOCKED — SSO redirect: ${currentUrl}`);
        }
      } catch { /* URL 读不到时保持原判定 */ }
    }
    if (fnBlocked) {
      reactResult = {
        expectedMet: false,
        conclusion: 'blocked',
        actions: [{
          action: { tool: 'done', verdict: 'blocked', text: `Environment blocked: ${fnError}` },
          toolOutput: '',
          result: 'ok',
        }],
        agentScreenshots: [],
      };
      console.log(`[keveGoal] 🚫 "${options.step}" BLOCKED — 环境错误，跳过 Agent Re-Act`);
    } else if (fnErrorRaw?.name === 'ScreenshotDiffError') {
      reactResult = {
        expectedMet: false,
        conclusion: 'fail',
        actions: [{
          action: { tool: 'done', verdict: 'fail', text: fnError },
          toolOutput: fnErrorRaw.shotDiff?.message || '',
          result: 'ok',
        }],
        agentScreenshots: [],
      };
      console.log(`[keveGoal] 📊 "${options.step}" 截图差异超阈值 — 确定性失败`);
    } else if (options.deterministic && fn && !fnError) {
      // ── 确定性短路：fn 内的断言已完整覆盖 expected ──
      // 与 fnBlocked / 截图差异同属「确定性事实」，不进 Re-Act。
      // 进入 Re-Act 只会让 Agent 重读一句宽泛的步骤文案，把动作做到本步之外。
      reactResult = {
        expectedMet: true,
        conclusion: 'pass',
        actions: [{
          action: {
            tool: 'done',
            verdict: 'pass',
            text: `Deterministic step: fn 断言已通过（${options.expected}）`,
          },
          toolOutput: '',
          result: 'ok',
        }],
        agentScreenshots: [],
      };
      console.log(`[keveGoal] ⚡ "${options.step}" 确定性步骤 — fn 断言通过，跳过 Agent Re-Act`);
    } else {
      // fn 成功 / 失败都交给评测器。fn 只是前置动作与确定性校验：
      //  - fn 成功 ≠ expected 达成（fn 可能只覆盖预期的一个子集）；
      //  - fn 失败 ≠ 不可恢复（普通运行时错误下页面可能仍可探索自愈）。
      // 「先评测、再决定放行还是探索」由这一轮承担：Agent 先观察真实页面评测
      // expected，达成即 done(pass) 放行，未达成再继续探索。
      let explored: CyGoalExploreResult | undefined;
      if (explorer) {
        try {
          logLine(fnError
            ? `[keveGoal] 🤖 "${options.step}" fn failed — entering Agent Re-Act`
            : `[keveGoal] 🤖 "${options.step}" fn succeeded — entering Agent Re-Act for final verdict`);
          explored = await explorer(options, {
            fnSource,
            fnError,
            goalScreenshotBefore: goalScreenshotBefore || undefined,
            fnAfterScreenshot: fnAfterScreenshot || undefined,
            specFilePath: state.file || undefined,
            testTitle: state.title,
          });
        } catch (err: any) {
          // Cypress 下浏览器控制台不回流 Node stdout，必须同时写用例日志，否则
          // 探索层异常在 CI 里完全不可见（报告只剩一个没有归因的 fail）。
          logLine(`[keveGoal] ⚠️ "${options.step}" 探索异常：${err?.message || err}`);
        }
      } else {
        logLine(`[keveGoal] ℹ️ "${options.step}" 未注册探索器，跳过 Agent Re-Act`);
      }
      reactResult = explored || {
        expectedMet: false,
        conclusion: isAssertionFailure(fnError) ? 'fail' : 'fail',
        actions: [{
          action: { tool: 'done', verdict: 'fail', text: fnError },
          toolOutput: '',
          result: 'ok',
        }],
        agentScreenshots: [],
      };
    }

    // ── 确定性覆盖：fn 断言失败不允许被 Agent 判成 pass ──
    // 覆盖发生在此处，事后无法从 reactResult 反推（conclusion 已被改写），
    // 因此就地留痕，供面板与 errorMessage 说明「为什么和 Agent 的结论相反」。
    let overriddenByFn = false;
    // 证据门：Agent done(pass) 必带完成时截图——有截图佐证的语义通过，不被 fn
    // 精确断言的格式差异（空格/全半角等）覆盖为 FAIL；无证据仍维持覆盖防幻觉假绿。
    const hasAgentEvidence = (reactResult.agentScreenshots?.length ?? 0) > 0;
    if (fnError && !fnBlocked && reactResult.expectedMet && isAssertionFailure(fnError) && !hasAgentEvidence) {
      console.log(`[keveGoal] ⚠️ "${options.step}" Agent 判 PASS 但 fn 断言失败 — 覆盖为 FAIL`);
      reactResult.expectedMet = false;
      reactResult.conclusion = 'fail';
      overriddenByFn = true;
    }

    const conclusion = reactResult.expectedMet ? 'pass' : (reactResult.conclusion || 'fail');
    const recoveredFromFnError = Boolean(fnError && !fnBlocked && reactResult.expectedMet);
    const success = reactResult.expectedMet;

    // 失败归因必须自带上下文：只报「哪一步 / 为什么」其中的一半，都要回查报告
    // 才能定位。这里把第几步、步骤文案、fn 真实异常、Agent 判定理由一并带上。
    const doneAction = (reactResult.actions || [])
      .filter((a: any) => a.action?.tool === 'done')
      .pop();
    const agentText = doneAction?.action?.text;
    const doneVerdict = doneAction?.action?.verdict;
    const lastAction = (reactResult.actions || []).slice(-1)[0];
    const blockedReason = (() => {
      if (fnBlocked) return String(fnError);
      if (agentText) {
        // Agent 自述成功但终局被判 blocked：必须把矛盾点写出来，否则报告只剩一段成功文案。
        return doneVerdict && doneVerdict !== 'blocked'
          ? `${agentText}（done verdict=${doneVerdict}，终局判定为 blocked）`
          : agentText;
      }
      // 没有 done 结论时也给出可排查线索：最后动作是什么、用了几次模型调用。
      const lastTool = lastAction?.action?.tool;
      const lastOutput = String(lastAction?.toolOutput || '').replace(/\s+/g, ' ').slice(0, 80);
      const llmCalls = ((reactResult.diagnostics as any)?.ai?.llmCalls);
      const hints = [
        '无 done 结论',
        lastTool ? `最后动作=${lastTool}` : '无动作记录',
        lastOutput ? `输出=${lastOutput}` : '',
        Number.isFinite(llmCalls) ? `LLM 调用=${llmCalls}` : '',
      ].filter(Boolean);
      return `Agent blocked（${hints.join('；')}）`;
    })();
    const failure = describeGoalFailure({
      fnError,
      fnBlocked,
      shotDiff: fnErrorRaw?.name === 'ScreenshotDiffError',
      assertion: Boolean(fnError && isAssertionFailure(fnError)),
      overriddenByFn,
      agentText,
    });
    const failureDetail = `期望:${clip(options.expected, 160)} ｜ 实际:${failure.actual} ｜ 判定:${failure.verdict}`;

    const errorMessage = success
      ? undefined
      : conclusion === 'blocked'
        ? `Blocked: [步骤${order + 1} ${options.step}] ${blockedReason}`
        : fnErrorRaw?.name === 'ScreenshotDiffError'
          ? `[步骤${order + 1} ${options.step}] ${fnError}`
          : fnError && isAssertionFailure(fnError)
            ? `Assertion failed: [步骤${order + 1} ${options.step}] ${fnError}`
            : `Expected not achieved: [步骤${order + 1} ${options.step}] ${options.expected} — ${failure.actual}`;
    // 与 Playwright keve-test.ts 的终局日志同形，保证两端执行轨迹可逐行对照
    logLine(success
      ? `[keveGoal] ✅ "${options.step}" PASSED`
      : `[keveGoal] ❌ "${options.step}" FAILED (${conclusion}) — ${errorMessage}`);
    closeGoalPanelLog(panelLog, success, errorMessage);
    if (!success) {
      // 主行红条 + 独立详情行：面板上不点开任何东西就能回答
      // 第几步 / 期望什么 / 实际发生什么 / 谁判的。
      appendGoalFailurePanelLine(order, failureDetail);
    }

    // ── goal-after：优先取 agent done 时刻的截图，否则用 fn-after ──
    let goalScreenshotAfter = '';
    try {
      const lastWithShot = [...(reactResult.actions || [])].reverse().find((a: any) => a.screenshotPath);
      if (lastWithShot?.screenshotPath) goalScreenshotAfter = String(lastWithShot.screenshotPath);
    } catch { /* 非关键 */ }

    const goalResultPayload = {
      pageEvidence: await Promise.race([readAut(engine.rawPage(), startedEvidence, referer),
        new Promise<[]>(resolve => setTimeout(() => resolve([]), 500))]),
      step: options.step,
      expected: options.expected,
      precondition: options.precondition,
      order,
      success,
      actions: (reactResult.actions || []).map((a: any) => ({
        tool: a.action?.tool,
        role: a.action?.role,
        name: a.action?.name,
        url: a.action?.url,
        text: a.action?.text,
        toolOutput: typeof a.toolOutput === 'string' ? a.toolOutput.slice(0, 500) : undefined,
        reason: a.action?.reason,
        success: a.action?.success,
        verdict: a.action?.verdict,
        conclusion: deriveActionConclusion(reactResult.conclusion, a.action),
        result: a.result,
        error: a.error,
        evaluation: typeof a.evaluation === 'string' ? a.evaluation.slice(0, 300) : undefined,
        memory: typeof a.memory === 'string' ? a.memory.slice(0, 200) : undefined,
        nextGoal: typeof a.nextGoal === 'string' ? a.nextGoal.slice(0, 200) : undefined,
        screenshotPath: a.screenshotPath,
      })),
      finalSnapshot: reactResult.finalSnapshot ? String(reactResult.finalSnapshot).slice(0, 500) : undefined,
      diagnosticHints: reactResult.diagnosticHints || [],
      diagnostics: reactResult.diagnostics,
      goalScreenshotBefore: goalScreenshotBefore || undefined,
      goalScreenshotAfter: goalScreenshotAfter || undefined,
      /** 等待/变量赋值等不改 UI 的步骤：截图由 bridge 用相邻步骤补齐 */
      screenshotsSkipped: nonVisualStep || undefined,
      // 注意不能写成 `|| [...]`：空数组是 truthy，会把 fn-after 兜底截图短路丢弃。
      agentScreenshots: reactResult.agentScreenshots?.length
        ? reactResult.agentScreenshots
        : (fnAfterScreenshot ? [fnAfterScreenshot] : []),
      screenshotDiff: shotDiffs.length ? shotDiffs : undefined,
      conclusion,
      recoveredFromFnError: recoveredFromFnError || undefined,
    };

    addAttachment({
      name: 'keveGoalResult',
      contentType: 'application/json',
      // base64 编码：与 Playwright JSON reporter 的 attachment body 序列化格式一致
      body: encodeAttachmentBody(JSON.stringify(goalResultPayload)),
    });

    const result: any = {
      success,
      conclusion,
      actions: reactResult.actions || [],
      finalSnapshot: reactResult.finalSnapshot,
      error: success ? undefined : new Error(errorMessage),
    };
    await keveAspect.runPhase('after', ctx, result, result.error);

    if (!success) throw result.error || new Error(`keveGoal "${options.step}" failed`);
    return fnResult;
  };
}
