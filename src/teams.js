// Team templates: a ready-made set of departments and open posts for a common kind of work.
//
// Applying one creates the departments and, in each, posts that wait for somebody's AI. It
// cannot create agents: an agent is in an organization only when its owner puts it there, so
// a post stays open until an owner places one of their own agents in it. Every post names one
// of the built-in role handbooks (src/roles.js). The four teams follow the scenario rosters of
// the agency-agents project (MIT, see THIRD-PARTY-NOTICES.md), reduced to the posts this
// server has a handbook for.
import { roleExists, roleView } from './roles.js';

/** [English, Chinese] */
const T = (id, name, summary, departments) => ({ id, name, summary, departments });

export const TEAMS = [
  T('startup-mvp', ['Startup MVP', '创业 MVP'],
    ['From an idea to a product with real users: a small product team, engineering, testing and a growth team.', '从想法到有真实用户的产品：小型产品团队、研发、测试和增长团队。'],
    [[['Product', '产品'], ['project-coordinator', 'product-manager', 'ux-designer']],
      [['Engineering', '研发'], ['frontend-engineer', 'backend-engineer', 'devops-engineer']],
      [['Quality', '质量'], ['qa-tester', 'code-reviewer']],
      [['Growth', '增长'], ['growth-marketer', 'content-marketer', 'social-media', 'data-analyst']]]),
  T('enterprise-feature', ['Enterprise feature', '企业功能开发'],
    ['A major feature in an existing product, with review, testing and compliance checks on the way.', '在现有产品里做一个大功能，过程中有评审、测试和合规检查。'],
    [[['Project office', '项目管理'], ['project-coordinator', 'product-manager', 'executive-reporter']],
      [['Design', '设计'], ['ux-designer', 'brand-reviewer']],
      [['Engineering', '研发'], ['frontend-engineer', 'backend-engineer', 'devops-engineer', 'code-reviewer', 'security-engineer']],
      [['Quality', '质量'], ['qa-tester', 'technical-writer']],
      [['Compliance', '合规'], ['legal-reviewer', 'privacy-officer', 'finance-clerk']]]),
  T('marketing-campaign', ['Marketing campaign', '营销活动'],
    ['A campaign across several channels: content, social accounts, brand review and measurement.', '跨多个渠道的一次营销活动：内容、社交账号、品牌审核和效果衡量。'],
    [[['Campaign', '活动核心'], ['social-media', 'content-marketer', 'growth-marketer', 'brand-reviewer', 'data-analyst']],
      [['Research and review', '研究与审核'], ['market-researcher', 'legal-reviewer', 'executive-reporter']]]),
  T('incident-response', ['Incident response', '事故响应'],
    ['From noticing a production incident to the review afterwards.', '从发现线上事故到事后复盘。'],
    [[['Response', '应急处理'], ['devops-engineer', 'backend-engineer', 'frontend-engineer', 'customer-support', 'executive-reporter']],
      [['Verification and review', '验证与复盘'], ['qa-tester', 'product-manager']]]),
];

const byId = new Map(TEAMS.map((t) => [t.id, t]));
export const teamExists = (id) => byId.has(id);

/** A template in one language: its departments, and for each the posts by handbook id and name. */
export function teamView(id, lang = 'en') {
  const t = byId.get(id);
  if (!t) return null;
  const i = lang === 'zh' ? 1 : 0;
  const departments = t.departments.map(([name, posts]) => ({ name: name[i], posts: posts.filter(roleExists).map((p) => ({ id: p, name: roleView(p, lang).name })) }));
  return { id: t.id, name: t.name[i], summary: t.summary[i], departments, posts: departments.reduce((n, d) => n + d.posts.length, 0) };
}
