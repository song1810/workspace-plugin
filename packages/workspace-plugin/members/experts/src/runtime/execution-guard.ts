import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-subagent';
import type {} from '@deepseek-ai/dsh-agent-team';
import * as Persona from '@deepseek-ai/dsh-persona';
import * as SkillFiles from '@deepseek-ai/dsh-skill-filesystem';
import { expertPresetDir, readExpertPreset } from './preset-compiler.js';
import { join } from 'node:path';
import { ExpertsError } from '../domain/values.js';
import { expertPersonaConfig } from './preset-compiler.js';

/** Asset admission and role composition only. No child driver, mailbox or Team state. */
export function registerExpertExecutionGuard(ctx: Context): void {
  const installed = new WeakMap<Agent, string>();

  async function prepare(agent: Agent, signal: AbortSignal | undefined, creating: boolean): Promise<void> {
    const header = agent.session.header;
    let root = agent;
    let memberName: string | undefined;
    try {
      root = ctx.subagents.rootOf(agent);
      if (root !== agent) {
        const name = ctx.subagents.namesOf(agent).self;
        memberName = name.split('/').at(-1);
      }
    } catch (error) {
      // Catalog discovery can trail the creation event. The pre-step retries
      // after the parent catalog has published the child.
      if (creating && header.parentSession) return;
      throw error;
    }
    // The live preset is authoritative. A derived Session can keep an older
    // expert value in its header after its root was dismissed or switched to a
    // native preset; the root composition, not that stale header, decides
    // whether this execution still needs an expert binding.
    const rootPreset = ctx.agentPresets.composedPreset(root.ctx) ?? root.session.header.agentPreset;
    // A summoned expert can be dismissed before the first turn, which switches
    // the still-blank Session back to a native preset. Such a Session is no
    // longer an expert execution, so the binding no longer governs it.
    if (!rootPreset?.startsWith('wd-exp-')) return;
    const actor = await ctx.workspaceIdentity.resolve({ sessionId: String(root.id) }, signal);
    let role;
    try {
      role = await ctx.workspaceExperts.resolveNativeRole(actor, String(root.id), memberName, signal);
    } catch (error) {
      const unbound = error instanceof ExpertsError && error.code === 'experts/not-found' && error.details?.reason === 'unbound';
      // The trusted create endpoint stores a Lead asset binding after Agent creation.
      // Its first pre-step must still verify the binding before reaching the model.
      // A resumed official Team child is announced before Team's own serial
      // recovery listener may have restored its runtime membership. Defer only
      // this creation edge; agent/pre-step below still requires the recovered
      // root binding and rejects a genuinely unbound expert child.
      if (unbound && creating && root !== agent && header.parentSession) return;
      if (unbound && creating && root === agent && !header.parentSession) return;
      throw error;
    }
    if (role.binding.presetRevisionRef !== rootPreset) throw new ExpertsError('experts/conflict', '原生任务 preset 与固定专家组合不一致。');
    if (root !== agent) {
      if (header.parentSession !== root.id || header.cwd !== root.session.header.cwd) throw new ExpertsError('experts/conflict', '官方成员与主任务的父关系或工作区不一致。');
      const childActor = await ctx.workspaceIdentity.resolve({ sessionId: String(agent.id) }, signal);
      if (childActor.principalId !== actor.principalId || childActor.organizationId !== actor.organizationId) throw new ExpertsError('experts/forbidden', '成员和主任务不属于同一授权主体。');
    }
    const { revision } = role;
    if (root === agent && !revision.definition.team) return;
    if (installed.get(agent) === revision.compositionDigest) return;
    signal?.throwIfAborted();
    // Read only our already verified immutable composition, not arbitrary plugins.
    const rows = (JSON.parse(await readExpertPreset(revision.presetRevisionRef)) as { plugins: { name?: string; config?: SkillFiles.Config }[] }).plugins;
    const skills = rows.find(row => row.name === '@deepseek-ai/dsh-skill-filesystem')?.config;
    if (!skills) throw new ExpertsError('experts/dependency-missing', '固定专家组合缺少技能目录。');
    const definition = revision.definition;
    const packageRoot = definition.packageDocuments ? join(expertPresetDir(revision.presetRevisionRef), 'expert-package') : undefined;
    // The official Agent scope owns these providers and their disposal.
    const persona = agent.ctx.plugin(Persona, expertPersonaConfig({ definition, packageRoot, teamMembers: revision.teamMembers }));
    ctx.effect(() => () => persona.dispose());
    await persona;
    const skillFiles = agent.ctx.plugin(SkillFiles, skills);
    ctx.effect(() => () => skillFiles.dispose());
    await skillFiles;
    signal?.throwIfAborted();
    installed.set(agent, revision.compositionDigest);
  }

  ctx.on('agent/created', async ({ agent, signal }) => { await prepare(agent, signal, true); });
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    await prepare(agent, signal, false);
    return next();
  });
}
