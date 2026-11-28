import { NetworkNode, FirewallRule, FirewallPolicy, ConnState, RuleAction, AddressList } from '@/types/firewall';
import { getNodeName } from './nodeNames';

export interface RuleCheckResult {
  ruleId: string;
  ruleNumber?: number;
  matched: boolean;
  action: RuleAction | 'continue';
  reason: string;
}

export interface CheckRulesInput {
  nodes: NetworkNode[];
  rules: FirewallRule[];
  /** Named groups of VLANs/hosts a rule's source/destination may reference. */
  addressLists?: AddressList[];
  firewallPolicy: FirewallPolicy;
  /** The actual packet: its real source and destination (a reply goes back, so it is the request reversed). */
  sourceId: string;
  destinationId: string;
  /** true for a packet of an existing connection (state established), false for the first packet (state new). */
  isReply: boolean;
}

/**
 * Does `ruleNodeId` (an exact node, an ANY_* wildcard, a VLAN, or an address
 * list) cover the node `packetNodeId` belongs to? A rule aimed at a VLAN (or
 * at an address list containing that VLAN) also covers every host directly
 * attached to it — otherwise a "DATA -> IOT" rule would never recognize
 * traffic from "Host 1" even though it lives inside DATA.
 */
export function matchesWildcard(
  nodes: NetworkNode[],
  ruleNodeId: string,
  packetNodeId: string,
  addressLists: AddressList[] = []
): boolean {
  if (ruleNodeId === packetNodeId) return true;
  if (ruleNodeId === 'ANY') return true;

  const packetNode = nodes.find(n => n.id === packetNodeId);
  if (!packetNode) return false;

  const packetParent = packetNode.parentId ? nodes.find(n => n.id === packetNode.parentId) : undefined;

  if (ruleNodeId === 'ANY_VLAN' && (packetNode.type === 'vlan' || packetParent?.type === 'vlan')) return true;
  if (ruleNodeId === 'ANY_HOST' && packetNode.type === 'host') return true;
  if (ruleNodeId === 'ANY_INTERNET' && packetNode.type === 'internet') return true;

  const ruleNode = nodes.find(n => n.id === ruleNodeId);
  if (ruleNode?.type === 'vlan' && packetNode.type === 'host' && packetNode.parentId === ruleNodeId) {
    return true;
  }

  const list = addressLists.find(l => l.id === ruleNodeId);
  if (list) {
    if (list.memberIds.includes(packetNodeId)) return true;
    if (packetParent && list.memberIds.includes(packetParent.id)) return true;
  }

  return false;
}

/** Synthetic result id for a packet sent by the router itself (chain output). */
export const OUTPUT_CHAIN_RULE_ID = 'output-chain';

/**
 * Pure rule-evaluation engine: given a topology, a ruleset, the default
 * policy and one packet (its real source and destination, and whether it
 * belongs to an existing connection), returns the top-to-bottom evaluation
 * trace, first match wins. No React, no side effects — safe to call from
 * tests or a batch grader.
 *
 * Rules match literally, like RouterOS: source and destination must match
 * the packet as it travels. A reply therefore needs a rule in the reply
 * direction (or a rule with ANY), not the rule of the original request.
 */
export function checkRules({
  nodes,
  rules,
  addressLists = [],
  firewallPolicy,
  sourceId,
  destinationId,
  isReply
}: CheckRulesInput): RuleCheckResult[] {
  const results: RuleCheckResult[] = [];
  const srcId = sourceId;
  const dstId = destinationId;

  const sourceNode = nodes.find(n => n.id === srcId);
  const destNode = nodes.find(n => n.id === dstId);
  const packetState: ConnState = isReply ? 'established' : 'new';
  const packetSrcName = getNodeName(nodes, srcId, addressLists);
  const packetDstName = getNodeName(nodes, dstId, addressLists);

  // Traffic the router itself sends (e.g. its reply to a management
  // connection) leaves through chain output, which the simulator does not
  // filter — on RouterOS that chain accepts by default as well.
  if (sourceNode?.type === 'router') {
    return [{
      ruleId: OUTPUT_CHAIN_RULE_ID,
      matched: true,
      action: 'allow',
      reason: `Pakket komt van de router zelf (${packetSrcName} → ${packetDstName}): dat is chain output, die de simulator niet filtert — doorgelaten.`
    }];
  }

  // Rules are evaluated top to bottom, first match wins. Sort a copy: sorting
  // the caller's array in place would silently reorder React state.
  const sortedRules = [...rules].sort((a, b) => a.order - b.order);

  for (let i = 0; i < sortedRules.length; i++) {
    const rule = sortedRules[i];
    const ruleNumber = i + 1;
    const srcName = getNodeName(nodes, rule.sourceId, addressLists);
    const dstName = getNodeName(nodes, rule.destinationId, addressLists);

    // Check if rule matches this packet (with wildcard support), per field
    const directSrcMatch = matchesWildcard(nodes, rule.sourceId, srcId, addressLists);
    const directDstMatch = matchesWildcard(nodes, rule.destinationId, dstId, addressLists);
    const reverseSrcMatch = matchesWildcard(nodes, rule.sourceId, dstId, addressLists);
    const reverseDstMatch = matchesWildcard(nodes, rule.destinationId, srcId, addressLists);
    const directMatch = directSrcMatch && directDstMatch;
    const reverseMatch = reverseSrcMatch && reverseDstMatch;

    if (!directMatch) {
      // Derive the reason from the first criterion that actually fails, in
      // order: richting (direction) -> bron -> bestemming. reverseMatch is only
      // used for this explanation — rules never match in reverse.
      if (reverseMatch) {
        const hint = isReply
          ? ` Voor dit pakket heb je een regel ${packetSrcName} → ${packetDstName} (established) nodig, of een regel met ANY.`
          : '';
        results.push({
          ruleId: rule.id,
          ruleNumber,
          matched: false,
          action: 'continue',
          reason: `Regel ${ruleNumber} (${srcName} → ${dstName}): verkeerde richting — deze regel geldt voor verkeer ${srcName} → ${dstName}, dit pakket gaat ${packetSrcName} → ${packetDstName}.${hint} Ga verder...`
        });
      } else if (!directSrcMatch) {
        results.push({
          ruleId: rule.id,
          ruleNumber,
          matched: false,
          action: 'continue',
          reason: `Regel ${ruleNumber} (${srcName} → ${dstName}): bron komt niet overeen (regel verwacht ${srcName}, pakket komt van ${packetSrcName}). Ga verder...`
        });
      } else {
        results.push({
          ruleId: rule.id,
          ruleNumber,
          matched: false,
          action: 'continue',
          reason: `Regel ${ruleNumber} (${srcName} → ${dstName}): bestemming komt niet overeen (regel verwacht ${dstName}, pakket gaat naar ${packetDstName}). Ga verder...`
        });
      }
      continue;
    }

    // Direction is fine — now check the connection state. Literally, like
    // RouterOS: related is a state of its own (ICMP errors, FTP data), so a
    // rule with only "related" does not match an established packet — which
    // is why the classic rule lists both.
    const stateOk = rule.connectionStates.includes(packetState);

    if (!stateOk && packetState === 'established' && rule.connectionStates.includes('related')) {
      results.push({
        ruleId: rule.id,
        ruleNumber,
        matched: false,
        action: 'continue',
        reason: `Regel ${ruleNumber} (${srcName} → ${dstName}): connection state komt niet overeen (regel: ${rule.connectionStates.join(',')}, pakket: established). Let op: related is niet hetzelfde als established — gewoon antwoordverkeer is established. Zet beide aan, zoals in "established,related". Ga verder...`
      });
      continue;
    }

    if (!stateOk) {
      results.push({
        ruleId: rule.id,
        ruleNumber,
        matched: false,
        action: 'continue',
        reason: `Regel ${ruleNumber} (${srcName} → ${dstName}): connection state komt niet overeen (regel: ${rule.connectionStates.join(',')}, pakket: ${packetState}). Ga verder...`
      });
      continue;
    }

    results.push({
      ruleId: rule.id,
      ruleNumber,
      matched: true,
      action: rule.action,
      reason: `Regel ${ruleNumber} matcht: ${srcName} → ${dstName} (${rule.connectionStates.join(',')}) → ${rule.action.toUpperCase()}`
    });
    break;
  }

  // If no rule matched, check security rules before applying default policy
  if (results.length === 0 || results.every(r => !r.matched)) {
    // Security rule: Block new connections from internet to internal networks (VLAN/host)
    // unless explicitly allowed by a rule
    if (!isReply && sourceNode?.type === 'internet' &&
      (destNode?.type === 'vlan' || destNode?.type === 'host')) {
      results.push({
        ruleId: 'security-internet-block',
        matched: true,
        action: 'drop',
        reason: `SECURITY: Nieuw verkeer van Internet naar interne netwerken is standaard GEBLOKKEERD (geen expliciete allow regel gevonden)`
      });
    } else {
      // Apply default policy
      const defaultAction = firewallPolicy === 'allow-all' ? 'allow' : 'drop';
      const policyName = firewallPolicy === 'allow-all' ? 'ALLOW (default allow)' : 'DENY (default deny)';
      results.push({
        ruleId: 'default',
        matched: true,
        action: defaultAction,
        reason: `Geen matchende regel gevonden. Default policy: ${policyName}`
      });
    }
  }

  return results;
}

export type ConnectionStage = 'request' | 'reply' | 'followUp';

export interface ConnectionEvaluation {
  /** First packet, source -> destination, state new. */
  request: RuleCheckResult[];
  /** Answer, destination -> source, state established (absent if the request was blocked). */
  reply?: RuleCheckResult[];
  /** Next packets of the client, source -> destination, state established (absent if the reply was blocked). */
  followUp?: RuleCheckResult[];
  /** true only when all three stages were allowed. */
  allowed: boolean;
  /** The stage that blocked the connection, if any. */
  blockedAt?: ConnectionStage;
}

export const finalAction = (results: RuleCheckResult[]) => results[results.length - 1]?.action;

/**
 * Evaluates a whole connection the way a stateful firewall sees it (as in
 * a TCP handshake): the request (new), the reply coming back (established,
 * reversed direction) and the client's next packets (established, original
 * direction). On RouterOS all three must pass, otherwise the connection
 * breaks — which is why the classic setup uses one global
 * "accept established,related" rule.
 */
export function evaluateConnection(
  input: Omit<CheckRulesInput, 'isReply'>
): ConnectionEvaluation {
  const { sourceId, destinationId } = input;

  const request = checkRules({ ...input, isReply: false });
  if (finalAction(request) !== 'allow') return { request, allowed: false, blockedAt: 'request' };

  const reply = checkRules({ ...input, sourceId: destinationId, destinationId: sourceId, isReply: true });
  if (finalAction(reply) !== 'allow') return { request, reply, allowed: false, blockedAt: 'reply' };

  const followUp = checkRules({ ...input, isReply: true });
  if (finalAction(followUp) !== 'allow') return { request, reply, followUp, allowed: false, blockedAt: 'followUp' };

  return { request, reply, followUp, allowed: true };
}
