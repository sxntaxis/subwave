import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { createDirectorDiscovery } from '../../music/clap2-director-discovery.js';
export function directorDiscoveryTools(session:ReturnType<typeof createDirectorDiscovery>):ToolSet{
  const tools:ToolSet={};
  if(session.hasConcepts)tools.inspectMusicalConcepts=tool({
    description:'Explore up to three Atlas musical concepts in a captured catalogue scope. Returns exact high-affinity tail counts and their actual intersection across all covered recordings; ambiguous terms return dictionary choices. Not verified labels or a queue guarantee.',
    inputSchema:z.object({scope:z.enum(['configured','currentDiscovery','hardPolicyCeiling','upcoming']),terms:z.array(z.string().min(1).max(160)).min(1).max(3)}),
    execute:({scope,terms},context)=>session.concepts(scope,terms,context.abortSignal),
  });
  if(session.hasBridges)tools.exploreMusicalBridges=tool({
    description:'Compare acoustic bridges from the latest verified recording toward actual current or upcoming repertoire opening probes. Evaluates the whole captured current discovery cohort; returns boundary and ordered development evidence, never queue reservations.',
    inputSchema:z.object({target:z.enum(['currentDiscovery','upcoming'])}),
    execute:({target},context)=>session.bridges(target,context.abortSignal),
  });
  return tools;
}
