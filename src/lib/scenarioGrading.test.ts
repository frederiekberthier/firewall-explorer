import { describe, it, expect } from 'vitest';
import { runIntent, lintRules, gradeScenario, summarizeRequirements } from './scenarioGrading';
import { NetworkNode, FirewallRule } from '@/types/firewall';
import { findScenario } from '@/data/scenarios';

// By id, not by position: new scenarios can be added anywhere in the catalogue.
const KANTOOR = findScenario('h5-1-kantoor-sec')!;
import { Scenario } from '@/types/scenario';

const router: NetworkNode = { id: 'router', type: 'router', name: 'Router', x: 0, y: 0, parentId: null };
const internet: NetworkNode = { id: 'internet', type: 'internet', name: 'Internet', x: 0, y: 0, parentId: 'router' };
const data: NetworkNode = { id: 'data', type: 'vlan', name: 'DATA', x: 0, y: 0, parentId: 'router', vlanId: 10, subnet: '192.168.10.0/24', gateway: '192.168.10.1' };
const sec: NetworkNode = { id: 'sec', type: 'vlan', name: 'SEC', x: 0, y: 0, parentId: 'router', vlanId: 20, subnet: '192.168.20.0/24', gateway: '192.168.20.1' };

const nodes: NetworkNode[] = [router, internet, data, sec];

function rule(overrides: Partial<FirewallRule>): FirewallRule {
  return {
    id: 'r',
    sourceId: data.id,
    destinationId: internet.id,
    connectionStates: ['new'],
    action: 'allow',
    order: 0,
    ...overrides
  };
}

describe('runIntent', () => {
  it('passes an allow intent only when request, reply and follow-up packets all succeed', () => {
    const intent = KANTOOR.intents!.find(i => i.id === 'i1')!; // DATA -> Internet, expect allow
    const newRule = rule({ id: 'r1', order: 0 }); // DATA -> Internet (new)

    // Only a 'new' rule, no established/related -> the reply is dropped, so it must fail
    expect(runIntent(intent, nodes, [newRule], 'block-all').pass).toBe(false);

    // An established rule in the *request* direction does not cover the reply
    // (Internet -> DATA) — rules match literally, as on RouterOS.
    const sameDirection = [newRule, rule({ id: 'r2', connectionStates: ['established', 'related'], order: 1 })];
    const replyBlocked = runIntent(intent, nodes, sameDirection, 'block-all');
    expect(replyBlocked.pass).toBe(false);
    expect(replyBlocked.reason).toContain('antwoord (Internet → DATA)');

    // Reply rule only: the client's follow-up packets (DATA -> Internet, established) are dropped.
    const replyOnly = [newRule, rule({ id: 'r2', sourceId: internet.id, destinationId: data.id, connectionStates: ['established', 'related'], order: 1 })];
    const followUpBlocked = runIntent(intent, nodes, replyOnly, 'block-all');
    expect(followUpBlocked.pass).toBe(false);
    expect(followUpBlocked.reason).toContain('vervolgpakketten (DATA → Internet, established)');

    // Both directions covered -> the connection works.
    expect(runIntent(intent, nodes, [...sameDirection, { ...replyOnly[1], id: 'r3', order: 2 }], 'block-all').pass).toBe(true);
  });

  it('passes an allow intent with one global established,related rule (ANY -> ANY)', () => {
    const intent = KANTOOR.intents!.find(i => i.id === 'i1')!; // DATA -> Internet, expect allow
    const rules: FirewallRule[] = [
      rule({ id: 'r0', sourceId: 'ANY', destinationId: 'ANY', connectionStates: ['established', 'related'], order: 0 }),
      rule({ id: 'r1', order: 1 })
    ];
    expect(runIntent(intent, nodes, rules, 'block-all').pass).toBe(true);
  });

  it('passes a drop intent when the default policy already blocks it', () => {
    const intent = KANTOOR.intents!.find(i => i.id === 'i3')!; // DATA -> SEC, expect drop
    expect(runIntent(intent, nodes, [], 'block-all').pass).toBe(true);
  });

  it('fails a drop intent when a rule wrongly allows it', () => {
    const intent = KANTOOR.intents!.find(i => i.id === 'i3')!; // DATA -> SEC, expect drop
    const rules: FirewallRule[] = [rule({ id: 'r1', destinationId: sec.id, order: 0 })];
    expect(runIntent(intent, nodes, rules, 'block-all').pass).toBe(false);
  });
});

describe('lintRules', () => {
  it('flags a rule shadowed by an earlier, identical rule', () => {
    const rules: FirewallRule[] = [
      rule({ id: 'r1', order: 0 }),
      rule({ id: 'r2', order: 1 }) // same source/dest/states as r1, placed after -> dead
    ];
    const findings = lintRules(rules);
    expect(findings.some(f => f.id === 'dead-rule-r2')).toBe(true);
  });

  it('does not flag rules for different source/destination pairs', () => {
    const rules: FirewallRule[] = [
      rule({ id: 'r1', order: 0 }),
      rule({ id: 'r2', destinationId: sec.id, order: 1 })
    ];
    expect(lintRules(rules)).toHaveLength(0 + 1); // only the missing-invalid-drop suggestion
    expect(lintRules(rules).some(f => f.severity === 'warning')).toBe(false);
  });

  it('suggests an invalid-drop rule when none exists', () => {
    const findings = lintRules([rule({ id: 'r1' })]);
    expect(findings.some(f => f.id === 'missing-invalid-drop')).toBe(true);
  });

  it('does not suggest invalid-drop when one already exists', () => {
    const findings = lintRules([
      rule({ id: 'r1' }),
      rule({ id: 'r2', connectionStates: ['invalid'], action: 'drop', order: 1 })
    ]);
    expect(findings.some(f => f.id === 'missing-invalid-drop')).toBe(false);
  });
});

describe('runIntent wildcards', () => {
  it('passes an ANY_VLAN intent only when every VLAN individually satisfies it', () => {
    const intent = { id: 'w1', requirementId: 'R1', description: '', from: 'ANY_VLAN', to: 'Internet', expect: 'allow' as const };

    // Only DATA has working rules (request, follow-up and reply) — SEC has none.
    const rules: FirewallRule[] = [
      rule({ id: 'r1', sourceId: data.id, destinationId: internet.id, connectionStates: ['new', 'established', 'related'], order: 0 }),
      rule({ id: 'r2', sourceId: internet.id, destinationId: data.id, connectionStates: ['established', 'related'], order: 1 })
    ];

    const failing = runIntent(intent, nodes, rules, 'block-all');
    expect(failing.pass).toBe(false);
    expect(failing.reason).toContain('SEC');

    const rulesForBoth: FirewallRule[] = [
      ...rules,
      rule({ id: 'r3', sourceId: sec.id, destinationId: internet.id, connectionStates: ['new', 'established', 'related'], order: 2 }),
      rule({ id: 'r4', sourceId: internet.id, destinationId: sec.id, connectionStates: ['established', 'related'], order: 3 })
    ];
    const passing = runIntent(intent, nodes, rulesForBoth, 'block-all');
    expect(passing.pass).toBe(true);
  });

  it('fails an ANY_VLAN drop intent when even one VLAN is wrongly allowed', () => {
    const intent = { id: 'w2', requirementId: 'R1', description: '', from: 'ANY_VLAN', to: 'SEC', expect: 'drop' as const };
    const rules: FirewallRule[] = [rule({ id: 'r1', sourceId: data.id, destinationId: sec.id, order: 0 })];

    const result = runIntent(intent, nodes, rules, 'block-all');
    expect(result.pass).toBe(false);
  });

  it('reports "no matching nodes" when a wildcard has nothing to expand to', () => {
    const intent = { id: 'w3', requirementId: 'R1', description: '', from: 'ANY_HOST', to: 'Internet', expect: 'allow' as const };
    // `nodes` has no host-type node at all.
    const result = runIntent(intent, nodes, [], 'block-all');
    expect(result.pass).toBe(false);
  });
});

describe('runIntent with an explicit state', () => {
  it('passes a state:"new" intent even without an established/related rule', () => {
    const intent = { id: 'n1', requirementId: 'R1', description: '', from: 'DATA', to: 'Internet', expect: 'allow' as const, state: 'new' as const };
    const rules: FirewallRule[] = [rule({ id: 'r1', connectionStates: ['new'] })];

    const result = runIntent(intent, nodes, rules, 'block-all');
    expect(result.pass).toBe(true);
  });

  it('fails a state:"established" intent when there is only a new-traffic rule', () => {
    const intent = { id: 'e1', requirementId: 'R1', description: '', from: 'DATA', to: 'Internet', expect: 'allow' as const, state: 'established' as const };
    const rules: FirewallRule[] = [rule({ id: 'r1', connectionStates: ['new'] })];

    const result = runIntent(intent, nodes, rules, 'block-all');
    expect(result.pass).toBe(false);
  });

  it('passes a state:"established" intent when a matching established/related rule exists, even without testing "new" separately', () => {
    const intent = { id: 'e2', requirementId: 'R1', description: '', from: 'DATA', to: 'Internet', expect: 'allow' as const, state: 'established' as const };
    const rules: FirewallRule[] = [rule({ id: 'r1', connectionStates: ['established', 'related'] })];

    const result = runIntent(intent, nodes, rules, 'block-all');
    expect(result.pass).toBe(true);
  });

  it('a legacy intent without any state still requires the full round trip', () => {
    const intent = { id: 'l1', requirementId: 'R1', description: '', from: 'DATA', to: 'Internet', expect: 'allow' as const };
    const rules: FirewallRule[] = [rule({ id: 'r1', connectionStates: ['new'] })];

    const result = runIntent(intent, nodes, rules, 'block-all');
    expect(result.pass).toBe(false);
  });
});

describe('gradeScenario', () => {
  it('reports all intents and lint findings together', () => {
    const report = gradeScenario(KANTOOR, nodes, [], 'block-all');
    expect(report.intentResults).toHaveLength(4);
    // R1 (DATA -> Internet, expect allow) fails: block-all with no rules at all
    expect(report.intentResults.find(r => r.intent.id === 'i1')?.pass).toBe(false);
    // R2/R3/R4 (expect drop) pass by default under block-all
    expect(report.intentResults.filter(r => r.intent.id !== 'i1').every(r => r.pass)).toBe(true);
  });
});

describe('lintRules and the "Alles (ANY)" option', () => {
  const globalEstablished = rule({ id: 'g', sourceId: 'ANY', destinationId: 'ANY', connectionStates: ['established', 'related'] });

  it('warns when ANY as source allows new traffic (that includes Internet)', () => {
    const findings = lintRules([rule({ id: 'r1', sourceId: 'ANY', destinationId: data.id, connectionStates: ['new'] })]);
    expect(findings.find(f => f.id === 'any-new-allow-r1')?.severity).toBe('warning');
  });

  it('does not warn about ANY for established-only or drop rules', () => {
    const findings = lintRules([
      { ...globalEstablished, order: 0 },
      rule({ id: 'd', sourceId: 'ANY', destinationId: sec.id, connectionStates: ['new'], action: 'drop', order: 1 })
    ]);
    expect(findings.some(f => f.id.startsWith('any-new-allow'))).toBe(false);
  });

  it('suggests moving the global established rule to the top when it is not first', () => {
    const findings = lintRules([rule({ id: 'r1', order: 0 }), { ...globalEstablished, order: 1 }]);
    expect(findings.find(f => f.id === 'global-established-not-first')?.message).toContain('positie 2');

    const onTop = lintRules([{ ...globalEstablished, order: 0 }, rule({ id: 'r1', order: 1 })]);
    expect(onTop.some(f => f.id === 'global-established-not-first')).toBe(false);
  });

  it('lets one global established rule plus a new rule satisfy a whole connection', () => {
    const intent = KANTOOR.intents!.find(i => i.id === 'i1')!; // DATA -> Internet, expect allow
    const rules = [{ ...globalEstablished, order: 0 }, rule({ id: 'r1', order: 1 })];
    expect(runIntent(intent, nodes, rules, 'block-all').pass).toBe(true);
  });

  it('warns about a related rule without established, and does not treat it as the global established rule', () => {
    const relatedOnly = rule({ id: 'rel', sourceId: 'ANY', destinationId: 'ANY', connectionStates: ['related'], order: 1 });
    const findings = lintRules([rule({ id: 'r1', order: 0 }), relatedOnly]);
    expect(findings.find(f => f.id === 'related-without-established-rel')?.severity).toBe('warning');
    expect(findings.some(f => f.id === 'global-established-not-first')).toBe(false);

    const both = lintRules([{ ...globalEstablished, order: 0 }]);
    expect(both.some(f => f.id.startsWith('related-without-established'))).toBe(false);
  });
});

describe('summarizeRequirements', () => {
  // R1 has two checks, R2 one, R3 none.
  const scenario: Scenario = {
    meta: { id: 's', title: 'S' },
    brief: { markdown: '', requirements: [{ id: 'R1', text: 'a' }, { id: 'R2', text: 'b' }, { id: 'R3', text: 'c' }] },
    topology: { internet: true, vlans: [{ name: 'DATA' }, { name: 'SEC' }] },
    intents: [
      { id: 'i1', requirementId: 'R1', description: 'DATA niet naar SEC', from: 'DATA', to: 'SEC', expect: 'drop', state: 'new' },
      { id: 'i2', requirementId: 'R1', description: 'DATA naar Internet', from: 'DATA', to: 'Internet', expect: 'allow', state: 'new' },
      { id: 'i3', requirementId: 'R2', description: 'SEC niet naar DATA', from: 'SEC', to: 'DATA', expect: 'drop', state: 'new' }
    ]
  };

  it('fails a requirement when any of its checks fails, and lists each failing check', () => {
    // No rules + block-all: every drop passes, the allow (i2) fails.
    const summaries = summarizeRequirements(scenario, gradeScenario(scenario, nodes, [], 'block-all'));
    expect(summaries.map(s => s.status)).toEqual(['fail', 'pass', 'untested']);
    expect(summaries[0].results).toHaveLength(2);
    expect(summaries[0].failing.map(f => f.intent.id)).toEqual(['i2']);
  });

  it('passes a requirement only when all of its checks pass', () => {
    const rules = [rule({ id: 'r1', sourceId: data.id, destinationId: internet.id, connectionStates: ['new'], order: 0 })];
    const summaries = summarizeRequirements(scenario, gradeScenario(scenario, nodes, rules, 'block-all'));
    expect(summaries[0].status).toBe('pass'); // state:'new' intents only test the request
  });

  it('marks every requirement as untested for a scenario without intents', () => {
    const noIntents = { ...scenario, intents: undefined };
    const summaries = summarizeRequirements(noIntents, gradeScenario(noIntents, nodes, [], 'block-all'));
    expect(summaries.every(s => s.status === 'untested')).toBe(true);
  });
});

describe('runIntent skips traffic that never passes the firewall', () => {
  const pc1: NetworkNode = { id: 'pc1', type: 'host', name: 'PC 1', x: 0, y: 0, parentId: data.id };
  const pc2: NetworkNode = { id: 'pc2', type: 'host', name: 'PC 2', x: 0, y: 0, parentId: data.id };
  const cam: NetworkNode = { id: 'cam', type: 'host', name: 'Camera', x: 0, y: 0, parentId: sec.id };
  const withHosts = [...nodes, pc1, pc2, cam];
  const intent = (from: string, to: string, expect: 'allow' | 'drop') =>
    ({ id: 'w', requirementId: 'R1', description: '', from, to, expect, state: 'new' as const });

  it('"every host may not reach every host" only tests hosts in different VLANs', () => {
    // Blocking PC 1/PC 2 -> Camera and back is enough; PC 1 <-> PC 2 is switched inside DATA.
    const result = runIntent(intent('ANY_HOST', 'ANY_HOST', 'drop'), withHosts, [], 'block-all');
    expect(result.pass).toBe(true);
    expect(result.reason).toContain('Getest voor 4 combinatie(s)');
    expect(result.reason).toContain('2 combinatie(s) binnen hetzelfde segment overgeslagen');
  });

  it('does not test a VLAN against a host inside that same VLAN', () => {
    // Allow DATA -> anything: without the fix, DATA -> PC 1 (same VLAN) had to be allowed by a rule too.
    const rules = [rule({ id: 'r1', sourceId: data.id, destinationId: 'ANY', connectionStates: ['new'], order: 0 })];
    const result = runIntent(intent('DATA', 'ANY_HOST', 'allow'), withHosts, rules, 'block-all');
    expect(result.reason).not.toContain('PC 1');
    expect(result.reason).not.toContain('PC 2');
  });

  it('marks an intent that only covers same-VLAN traffic as skipped, not as failed', () => {
    const result = runIntent(intent('PC 1', 'PC 2', 'drop'), withHosts, [], 'allow-all');
    expect(result.skipped).toBe(true);
    expect(result.reason).toContain('gaat via de switch en niet door de firewall');

    const scenario: Scenario = {
      meta: { id: 's', title: 'S' },
      brief: { markdown: '', requirements: [{ id: 'R1', text: 'PC 1 mag niet naar PC 2' }] },
      topology: { vlans: [{ name: 'DATA', hosts: ['PC 1', 'PC 2'] }] },
      intents: [intent('PC 1', 'PC 2', 'drop')]
    };
    const [summary] = summarizeRequirements(scenario, gradeScenario(scenario, withHosts, [], 'allow-all'));
    expect(summary.status).toBe('untested');
    expect(summary.skipped).toHaveLength(1);
  });
});

