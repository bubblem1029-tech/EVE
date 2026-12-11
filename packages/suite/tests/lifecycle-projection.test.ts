import { describe, expect, it } from 'vitest';
import { toDecorator } from '../src/dsl/toDecorator';

function render(dslList: Record<string, any>[], lifecycle?: Record<string, any>): string {
  return toDecorator({
    stepGroupId: 90090,
    caseName: 'lifecycle demo',
    env: 'test',
    dslList: dslList as any,
    lifecycle: lifecycle as any,
    account: null,
    variableList: [],
  } as any);
}

const openPage = { operation: 'OPEN_PAGE', text: '打开首页', value: 'https://a.com' };
const softCheck = {
  operation: 'CHECK_TEXT',
  text: '【前置条件 1】页面存在「数据集管理」',
  context: [{ type: 'text', value: '数据集管理' }],
  expectation: [{ type: 'TEXT_EXIST', value: { type: 'value', value: '数据集管理' }, context: [{ type: 'text', value: '数据集管理' }] }],
  lifecycle: { phase: 'precondition', soft: true },
};

describe('toDecorator lifecycle', () => {
  it('无生命周期配置时输出与原来一致（不含 testInfo 之外的辅助代码）', () => {
    const code = render([openPage]);
    expect(code).toContain('@keveScene(\'S90090\', "lifecycle demo（源 DSL 转译）")');
    expect(code).not.toContain('__skipScene');
    expect(code).not.toContain('finally');
  });

  it('软前置条件被 try/catch 包裹并在未满足时 skip 场景', () => {
    const code = render([openPage, softCheck]);
    expect(code).toContain('const __skipScene');
    expect(code).toContain('if (!__preMet) __skipScene("前置条件未满足：【前置条件 1】页面存在「数据集管理」");');
    expect(code).toContain('testInfo.skip(true, reason)');
  });

  it('软前置的接口校验不会被并入 OPEN_PAGE 就绪门', () => {
    const code = render([
      openPage,
      { operation: 'WAIT_RESPONSE', text: '软接口校验', urlPart: '/api/x', lifecycle: { phase: 'precondition', soft: true } },
    ]);
    expect(code).not.toContain('预注册就绪门');
    expect(code).toContain('前置条件未满足：软接口校验');
  });

  it('后置清理脚本在 finally 中执行且失败只告警', () => {
    const code = render([openPage], { teardownScripts: ['async (ctx) => { await ctx.fetch("/api/cleanup"); }'] });
    expect(code).toContain('} finally {');
    expect(code).toContain(`new Function('ctx', "return (async (ctx) => { await ctx.fetch(\\"/api/cleanup\\"); })(ctx)"))(__ctx)`);
    expect(code).toContain('[后置清理] 执行失败：');
  });

  it('后置清理可读取场景变量并通过浏览器发送同源请求', () => {
    const code = render([{
      operation: 'WRITE_GLOBAL',
      text: '保存本次创建的数据集 ID',
      context: [{ type: 'javascript', value: '123' }],
      value: { type: 'CUSTOM', value: 'createdDatasetId' },
    }], { teardownScripts: ['async (ctx) => { await ctx.browserFetch("/cleanup/" + ctx.variables.createdDatasetId); }'] });
    expect(code.indexOf('let createdDatasetId')).toBeLessThan(code.indexOf('    try {'));
    expect(code).toContain('variables: Object.freeze({ ["createdDatasetId"]: createdDatasetId })');
    expect(code).toContain('credentials: "same-origin", redirect: "error"');
    expect(code).toContain('url.origin !== location.origin');
  });

  it('声明式前置与脚本前置校验进入 @keveScene 选项', () => {
    const code = render([openPage], {
      preconditionText: ['已登录'],
      beforeScripts: ['() => true'],
    });
    expect(code).toContain('precondition: ["已登录"]');
    expect(code).toContain('before: async () => {');
    expect(code).toContain('return false;');
  });
});
