import type { BackendResult, LeadCard, LeadDetail, LeadGoal, LeadRequest, LeadWorker } from '@elevenex/shared';
import { previewSession, previewTask, type WorkspaceRowsFixture } from './workspace-rows-fixture';

const success = <T>(value:T):BackendResult<T> => ({ok:true,value});
const candidate = '2e89f11962dd8576cb70f4321bded359f1430f18';
const names = ['Retry envelope','Reconcile late webhooks','Balance checks','Duplicate charge replay','Check client backoff','Archive expired keys','Explain pending payments','Audit the retry window'];
const criteria = ['One charge per purchase', 'Retry completes within 250 ms', 'Existing clients keep working'];

function example(): LeadGoal {
  const workers = Array.from({length:25}, (_,i):LeadWorker => ({
    task:101+i, session:1001+i, name:names[i] ?? 'Contract checks · region ' + (i-7), branch:'retry-' + (i+1),
    group:i < 4 ? 'Payment safety' : i < 8 ? 'Client experience' : 'Regional checks', role:i === 4 ? 'verifier' : 'builder',
    agent:i % 2 ? 'Codex' : 'Claude', brief:'Check the retry boundary with a delayed response. Keep the existing API stable.',
    scope:['src'], after:i === 3 ? [102] : [], changed:1, tip:null,
    state:i === 1 || i === 3 ? 'blocked' : i === 0 || i === 4 ? 'assigned' : i > 5 ? 'integrated' : 'planned',
    note:['Testing timeout recovery','Needs the retry window','Compare receipt totals','Waiting on reconciliation','Checking older clients'][i] ?? '',
  }));
  return {
    task:100, session:1000, project:1, title:'Make payments safe to retry', branch:'feat/payment-retries',
    revision:4, next:'Try a delayed webhook', paused:false, used:21, workers, canUndo:false,
    brief:'Keep a slow connection from charging someone twice.', summary:'Two tasks need a retry window', criteria,
    limits:{parallel:4,assignments:36,integrate:true,builder:null,investigator:null,verifier:null},
    changes:['Two requests returned the same receipt. The mobile client check is still open.'], candidate,
    question:{ id:'de246737-e711-4295-b936-16a0e76361f0', deferred:false, choice:{
      title:'How long should a retry stay safe?', reason:'An offline checkout can reconnect the next day. A longer window prevents more duplicate charges and keeps more receipts in storage.',
      evidence:'Replayed the last 500 anonymized checkout attempts in the local test database. Two arrived after the first hour.',
      measures:['Safe retries','Storage','Response time'], recommend:0, delegable:true,
      waiting:'Two checks are on hold.',continues:'The client and gateway tests can run.',
      options:[
        {title:'Keep receipts for a day', values:['500 of 500','84 MB','184 ms'], risk:'More storage', impacts:[{task:102,brief:'Keep receipts for 24 hours'},{task:104,brief:'Replay a next-day charge'}]},
        {title:'One hour',values:['498 of 500','4 MB','161 ms'],risk:'Two late retries',impacts:[{task:102,brief:'Expire receipts after an hour'}]},
      ],
    }},
    proof:{task:105,session:1005,candidate,checker:'Client verifier',stale:false,accepted:false,
      checks:criteria.map((criterion,i)=>({criterion,verdict:i===2?'untested':'passed',observation:['500 attempts returned 500 unique receipts.','184 ms at the 95th percentile.','Android devices are still offline.'][i]!})),
      gaps:'Older Android clients',risk:'Late charges after receipt expiry',undo:'Revert the retry middleware and keep the receipt table.'},
  };
}

/** No harness output or credentials. Only the scoped workspace adapter is replaced. */
export class LeadFixture {
  private goals: LeadGoal[] = [];
  constructor(private readonly rows: WorkspaceRowsFixture) {}
  seed() {
    const first = example();
    const second: LeadGoal = { ...first, task:200, session:2000, project:2, title:'Faster checkout', workers:[], question:null, proof:null, next:'Measure first paint' };
    this.goals = [first,second];
    this.rows.tasks = [...this.rows.tasks,...this.goals.map(g=>previewTask(g.task,g.project,g.title,g.branch)),...first.workers.map(w=>previewTask(w.task,1,w.name,w.branch))];
    this.rows.sessions = [...this.rows.sessions,...this.goals.map(g=>previewSession(g.session,g.task,g.title)),...first.workers.map(w=>previewSession(w.session,w.task,w.name))];
    this.rows.announce({leads:[100,200]});
  }
  page = async () => success({ more:false, items:this.goals.map((g):LeadCard=>({
    ...g,children:g.workers,done:g.workers.filter(w=>w.state==='integrated').length,
    question:g.question ? { ...g.question, ...g.question.choice, created:1, urgent:true, blocked:2 } : null,
  })) });
  detail = async (_scope:string, task:number) => {
    const goal=this.goals.find(g=>g.task===task)!;
    return success<LeadDetail>({goal,problem:null,live:goal.workers.map(w=>({session:w.session,status:!goal.paused && w.state==='assigned'?'running':'done',agent:w.agent}))});
  };
  change = async (_scope:string, request:LeadRequest) => {
    const goal=this.goals.find(g=>g.task===request.task)!;
    const c=request.command;
    const next:LeadGoal={...goal,revision:goal.revision+1,
      question:c.action==='decide'?null:goal.question,
      paused:c.action==='pause'?c.paused:goal.paused,
      workers:goal.workers.map(w=> (c.action==='take'||c.action==='handback') && c.child===w.task ? {...w,state:c.action==='take'?'held':'assigned'} : w)};
    this.goals=this.goals.map(g=>g===goal?next:g);
    this.rows.announce({leads:[next.task]});
    return success({task:next.task,session:next.session,revision:next.revision,child:null,prompt:null,delivery:null});
  };
}
