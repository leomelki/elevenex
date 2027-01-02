import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { BackendResult, LeadCard, LeadDetail, LeadGoal, LeadPage, LeadReceipt, LeadWorker, WorkspaceChange, WorkspaceTask } from '@elevenex/shared';
import { Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BACKEND_API } from '../backend/backend-client.service';
import { WorkspaceStore } from '../workspace/workspace.store';
import { workspaceChange, workspaceSession, workspaceTask } from '../testing/samples';
import { LeadStore, initialLimits, rankQuestions } from './lead.store';

function card(task:number, blocked:number, urgent=false): LeadCard {
  return { task, project:task, session:100+task, title:'Goal ' + task, next:'Next', children:[], done:0, revision:1, paused:false,
    question:{ id:'q' + task, title:'Question', reason:'Material choice', urgent, blocked, created:task, deferred:false } };
}
function goal(task:number, more:Partial<LeadGoal>={}): LeadGoal {
  const option=(title:string)=>({title,values:[],risk:'',impacts:[]});
  return { task, project:task, session:100+task, title:'Goal ' + task, next:'Next', revision:1, paused:false, candidate:'abc', branch:'work', brief:'', summary:'', criteria:[], changes:[], used:0, canUndo:false, workers:[], proof:null, limits:initialLimits,
    question:{ id:'q' + task, deferred:false, choice:{ title:'Question', reason:'', evidence:'', waiting:'', continues:'', delegable:true, measures:[], recommend:1, options:[option('This'),option('That')] } }, ...more };
}
function worker(task:number, state:LeadWorker['state']): LeadWorker {
  return { task, session:100+task, name:'Task ' + task, group:'Work', role:'builder', agent:'opus', state, branch:'b', brief:'', scope:['.'], after:[], note:'', changed:1, tip:null };
}
const ok = <T>(value:T):BackendResult<T> => ({ok:true,value});

function setup() {
  const scopeId = signal<string | null>('scope');
  const deskQuestion = signal<string | null>(null);
  const selected = signal<{taskId:number; sessionId:number}|null>(null);
  const openSession = vi.fn(async (_scope:string, target:{taskId:number; sessionId:number}) => {selected.set(target);return target;});
  const workspace = { scopeId, machine:signal({id:'this'}), records:new Map<number,WorkspaceTask>(), taskRecord:(id:number)=>workspace.records.get(id)??null, deskQuestion, selected, openSession, activeProject:signal('all'), shownGit:signal(null), leadChanges:new Subject<WorkspaceChange>(),
    tasks:signal<{id:string;title?:string;sessions:{id:string}[]}[]>([]), projects:signal([]), offline:signal(false), closed:signal(false), pendingTask:signal(null), chatOpen:()=>!!selected(),
    showDesk:(id:string|null)=>{deskQuestion.set(id);selected.set(null);} };
  const api = {
    workspaceLeads:vi.fn(async ():Promise<BackendResult<LeadPage>>=>ok({items:[card(1,1),card(2,2)],more:false})),
    workspaceChangeLead:vi.fn(async ():Promise<BackendResult<LeadReceipt>>=>ok({task:17, session:24, revision:1, child:null, delivery:'queued',prompt:'abc'})),
    workspaceLead:vi.fn<(scope:string,task:number)=>Promise<BackendResult<LeadDetail>>>(async ()=>({ok:false,error:{code:'unavailable',message:'Offline'}})),
  };
  TestBed.configureTestingModule({providers:[LeadStore,{provide:WorkspaceStore,useValue:workspace},{provide:BACKEND_API,useValue:api}]});
  const store=TestBed.inject(LeadStore);
  TestBed.tick();
  return {store,workspace,api};
}

describe('Desk and lead ownership',()=>{
  afterEach(()=>TestBed.resetTestingModule());
  it('orders actionable choices by urgency, blocked work, then age without disturbing the current question', async()=>{
    const {store,workspace,api}=setup();
    await store.refresh();
    store.showDesk('q1');
    api.workspaceLeads.mockResolvedValue(ok({items:[card(4,0,true),card(2,2),card(1,1),card(3,2),{...card(5,20),paused:true}],more:false}));
    await store.refresh();
    expect(rankQuestions(store.cards()).map(c=>c.task)).toEqual([4,2,3,1]);
    expect(store.current()?.task).toBe(1);
    api.workspaceLeads.mockResolvedValue(ok({items:[card(4,0,true)],more:false}));
    await store.refresh();
    expect(workspace.deskQuestion()).toBe('q4');
    expect(store.notice()).toContain('resolved');
  });

  it('keeps older rows on live updates and drops closed ones',async()=>{
    const {store,api}=setup();
    api.workspaceLeads.mockResolvedValue(ok({items:[card(40,0)],more:true}));
    await store.refresh();
    api.workspaceLeads.mockResolvedValue(ok({items:[card(8,0),card(7,0)],more:false}));
    await store.refresh(true);
    api.workspaceLeads.mockResolvedValue(ok({items:[card(41,0)],pinned:[{...card(8,0),revision:2}],more:true}));
    await store.refresh();
    expect(api.workspaceLeads).toHaveBeenLastCalledWith('scope',undefined,undefined,expect.objectContaining({keep:[8,7]}));
    expect(store.cards().map(c=>c.task)).toEqual([41,8]);
    expect(store.more()).toBe(false);
    await store.latest();
    expect(store.older()).toEqual([]);
    expect(store.more()).toBe(true);
  });

  it('coalesces reports arriving during slow Desk and goal reads into one fresh snapshot',async()=>{
    const {store,api}=setup();
    await store.refresh();
    const before = { ...card(10,0), question:null, revision:1 };
    const after = { ...before, revision:7 };
    let finishPage!: (reply:BackendResult<LeadPage>)=>void;
    api.workspaceLeads.mockClear().mockImplementationOnce(()=>new Promise(resolve=>{finishPage=resolve;}))
      .mockResolvedValue(ok({items:[after],more:false}));
    const pages = Array.from({length:9},()=>store.refresh());
    expect(api.workspaceLeads).toHaveBeenCalledOnce();
    finishPage(ok({items:[before],more:false}));
    await Promise.all(pages);
    expect(api.workspaceLeads).toHaveBeenCalledTimes(2);
    expect(store.cards()).toEqual([after]);

    let finishPlan!: (reply:BackendResult<LeadDetail>)=>void;
    const detail = (revision:number)=>ok({goal:goal(10,{revision,question:null}),problem:null,live:[]});
    api.workspaceLead.mockClear().mockImplementationOnce(()=>new Promise(resolve=>{finishPlan=resolve;}))
      .mockResolvedValue(detail(7));
    const initial=store.readPlan(10);
    const updates=Array.from({length:9},()=>store.readPlan(10,true));
    expect(api.workspaceLead).toHaveBeenCalledOnce();
    finishPlan(detail(1));
    await initial;
    expect(await Promise.all(updates)).toEqual(updates.map(()=>detail(7)));
    expect(api.workspaceLead).toHaveBeenCalledTimes(2);
  });

  it('does not follow a pending refresh into a new scope even with the same task IDs',async()=>{
    const {store,workspace,api}=setup();
    await store.refresh();
    let finishPage!: (reply:BackendResult<LeadPage>)=>void;
    api.workspaceLeads.mockClear().mockImplementationOnce(()=>new Promise(resolve=>{finishPage=resolve;}))
      .mockResolvedValue(ok({items:[{...card(1,1), title:'Second machine'}],more:false}));
    const loading=store.refresh(), again=store.refresh();
    workspace.scopeId.set('second');
    TestBed.tick();
    finishPage(ok({items:[card(1,0)],more:false}));
    await Promise.all([loading,again]);
    expect(api.workspaceLeads).toHaveBeenCalledTimes(2);
    expect(store.cards()[0]?.title).toBe('Second machine');
  });

  it('surfaces idle failures across projects, then gets out of the way while the team retries',async()=>{
    const {store,workspace,api}=setup();
    const idle = { ...card(1,0), question: null, checks: ['failed'] as const, projectName: 'Another project' };
    const retry = { ...card(2,0), question: null, checks: ['failed'] as const, children:[worker(10,'assigned')] };
    api.workspaceLeads.mockResolvedValue(ok({more:false,running:[110],items:[
      idle, retry, { ...card(3,0), question:null, stale:true }, { ...card(4,0), stopped:true, question:null },
      { ...card(5,0), question:null, closing:true }, { ...card(6,0), question:null, paused:true, stale:true },
      { ...card(7,0), stale:true, question:{ ...card(7,0).question!, deferred:true } },
    ]}));
    await store.refresh();
    workspace.activeProject.set('2');
    expect(store.visible().map(c=>c.task)).toEqual([2]);
    expect(store.projectFor(idle)?.name).toBe('Another project');
    expect(store.concerns().map(c=>c.task)).toEqual([1,3,4,5]);
    expect(store.count()).toBe(4);
    workspace.leadChanges.next(workspaceChange({sessions:[{ ...workspaceSession(101,1),status:'running' }]}));
    expect(store.concerns().map(c=>c.task)).toEqual([3,4,5]);
    expect(store.summary(idle).phase).toBe('fixing');
    expect(store.summary(retry).phase).toBe('fixing');
  });

  it('keeps a tab for each goal and resets it at a new machine boundary',async()=>{
    const { store,workspace,api } = setup();
    api.workspaceLead.mockImplementation(async(_scope,task)=>ok({goal:goal(task),problem:null,live:[]}));
    await store.refresh();
    await store.open(card(1,1)); TestBed.tick();
    await vi.waitFor(()=>expect(store.goal()?.task).toBe(1));
    store.showTab('Conversation');
    await store.open(card(2,2)); TestBed.tick();
    await vi.waitFor(()=>expect(store.goal()?.task).toBe(2));
    expect(store.tab()).toBe('Question');
    await store.open(card(1,1)); TestBed.tick();
    await vi.waitFor(()=>expect(store.goal()?.task).toBe(1));
    expect(store.tab()).toBe('Conversation');
    workspace.machine.set({id:'other'}); workspace.scopeId.set('another'); TestBed.tick();
    await store.refresh(); TestBed.tick();
    await vi.waitFor(()=>expect(store.goal()?.task).toBe(1));
    expect(store.tab()).toBe('Question');
  });

  it('opens on the conversation, and has a result only once there is a plan',async()=>{
    const { store,api } = setup();
    const plain={question:null};
    api.workspaceLeads.mockResolvedValue(ok({items:[{...card(1,1),question:null}],more:false}));
    api.workspaceLead.mockResolvedValue(ok({goal:goal(1,plain),problem:null,live:[]}));
    await store.refresh();
    await store.open(card(1,1)); TestBed.tick();
    await vi.waitFor(()=>expect(store.goal()?.task).toBe(1));
    expect(store.tab()).toBe('Conversation');
    store.showTab('Result');
    expect([store.planned(),store.tab(),store.composerOnly()]).toEqual([false,'Conversation',false]);
    api.workspaceLead.mockResolvedValue(ok({goal:goal(1,{...plain,revision:2,criteria:['Works']}),problem:null,live:[]}));
    await store.retry(); TestBed.tick();
    expect([store.planned(),store.tab(),store.composerOnly()]).toEqual([true,'Conversation',false]);
    store.showTab('Result');
    expect(store.composerOnly()).toBe(true);
    expect(store.up()).toBe(true);
    expect([store.tab(),store.lead()]).toEqual(['Conversation',true]);
  });

  it('unfolds a question that arrives, folds one that is put off and never covers a result with it',async()=>{
    const { store,api } = setup();
    const asked=goal(1).question!, show=async(question:LeadGoal['question'],revision:number)=>{
      api.workspaceLead.mockResolvedValue(ok({goal:goal(1,{question,revision,criteria:['Works']}),problem:null,live:[]}));
      await store.retry(); TestBed.tick();
      expect(store.goal()?.revision).toBe(revision);
    };
    await store.refresh();
    await store.open(card(1,1)); TestBed.tick();
    await show(null,2);
    expect(store.tab()).toBe('Conversation');
    await show(asked,3);
    expect(store.tab()).toBe('Question');
    expect(store.context()).toContain('still open');
    store.showTab('Conversation');
    await show({...asked},4);
    expect(store.tab()).toBe('Conversation');
    store.showTab('Question');
    await show({...asked,deferred:true},5);
    expect(store.tab()).toBe('Conversation');
    store.showTab('Result');
    await show({...asked,id:'another'},6);
    expect(store.tab()).toBe('Result');
  });

  it('keeps the tasks nobody converses in out of the list of tasks',async()=>{
    const { store,workspace,api } = setup();
    const repo=(id:number,task:number)=>({repo:id,name:'r'+id,path:'/r'+id,task,branch:'work',candidate:'abc'});
    workspace.tasks.set([{id:'9',sessions:[{id:'90'}]},{id:'50',sessions:[]},{id:'51',sessions:[{id:'510'}]}]);
    api.workspaceLeads.mockResolvedValue(ok({items:[{...card(1,1),support:[50,51]},card(2,2)],more:false}));
    api.workspaceLead.mockResolvedValue(ok({goal:goal(1,{repos:[repo(1,1),repo(2,50)]}),remote:'origin',remotes:[{repo:2,remote:'upstream'}],problem:null,live:[]}));
    await store.refresh();
    await store.open(card(1,1)); TestBed.tick();
    await vi.waitFor(()=>expect(store.goal()?.repos).toHaveLength(2));
    expect(store.personal().map(task=>task.id)).toEqual(['9']);
    // The goal is closed, and somebody opened one of them again.
    api.workspaceLeads.mockResolvedValueOnce(ok({items:[card(2,2)],more:false}));
    await store.refresh();
    expect(store.personal().map(task=>task.id)).toEqual(['9','50','51']);
    await store.refresh();
    expect([...store.remotes()]).toEqual([[1,'origin'],[2,'upstream']]);
  });

  it('shows what it knows through a reconnect, and reads it again once the machine is back',async()=>{
    const { store,workspace,api } = setup();
    api.workspaceLead.mockImplementation(async(_scope,task)=>ok({goal:goal(task),problem:null,live:[]}));
    await store.refresh();
    await store.open(card(1,1)); TestBed.tick();
    await vi.waitFor(()=>expect(store.goal()?.task).toBe(1));
    api.workspaceLeads.mockClear().mockResolvedValue(ok({items:[card(1,1)],more:false}));
    api.workspaceLead.mockClear();
    // The new scope is there before its workspace can be read.
    workspace.offline.set(true); workspace.scopeId.set('again'); TestBed.tick();
    expect(api.workspaceLeads).not.toHaveBeenCalled();
    expect([store.known(),store.cards().length,store.goal()?.task]).toEqual([true,2,1]);
    workspace.offline.set(false); TestBed.tick();
    await vi.waitFor(()=>expect(store.cards()).toHaveLength(1));
    expect(api.workspaceLead).toHaveBeenCalledWith('again',1);
    // Another machine shows nothing of this one.
    workspace.machine.set({id:'other'}); workspace.scopeId.set(null); TestBed.tick();
    expect([store.known(),store.cards().length,store.goal()]).toEqual([false,0,null]);
  });

  it('lists work whose first message waits as a lead, until the lead is there',async()=>{
    const { store,workspace,api } = setup();
    const held=(more:Partial<WorkspaceTask>={}):WorkspaceTask=>({...workspaceTask(5),projectId:3,start:{requestId:'r',text:'Begin',state:'waiting'},...more});
    const row=()=>workspace.tasks.set([{id:'5',title:'Begin',sessions:[{id:'50'}]},{id:'9',title:'Mine',sessions:[{id:'90'}]}]);
    workspace.records.set(5,held()); workspace.records.set(9,workspaceTask(9)); row();
    await store.refresh();
    expect(store.beginning()).toMatchObject([{task:5,session:50,project:3,title:'Begin',stopped:false}]);
    expect(store.personal().map(task=>task.id)).toEqual(['9']);
    workspace.records.set(5,held({state:'failed'})); row();
    expect(store.beginning()[0]?.stopped).toBe(true);
    // The message is with the lead, and the list of leads is a moment behind.
    workspace.records.set(5,{...workspaceTask(5),projectId:3}); row();
    expect(store.beginning().map(card=>card.task)).toEqual([5]);
    api.workspaceLeads.mockResolvedValue(ok({items:[card(5,0)],more:false}));
    await store.refresh();
    expect([store.beginning().length,store.cards().length]).toEqual([0,1]);
  });

  it('offers to start once on an empty machine, so that Escape leads to the Desk',async()=>{
    const { store,workspace,api } = setup();
    api.workspaceLeads.mockResolvedValue(ok({items:[],more:false}));
    await store.refresh();
    expect(store.blank()).toBe(true);
    store.offerStart();
    expect(store.creating()).toBe(true);
    store.up(); store.offerStart();
    expect(store.creating()).toBe(false);
    workspace.machine.set({id:'other'}); workspace.scopeId.set('another'); TestBed.tick();
    store.offerStart();
    expect(store.creating()).toBe(true);
  });

  it('checks legacy limits before promoting a task or changing its limits', async () => {
    const { store, workspace, api } = setup();
    api.workspaceLeads.mockResolvedValue(ok({ items: [], more: false, optionalLeadLimits: false }));
    await store.refresh();
    workspace.selected.set({ taskId: 17, sessionId: 24 });
    await store.promote('Promote', { ...initialLimits, parallel: 3 });
    expect(store.error()).toContain('1–12 agents');
    await store.command({ action: 'limits', limits: { ...initialLimits, parallel: 3, assignments: 201 } }, goal(17));
    expect(api.workspaceChangeLead).not.toHaveBeenCalled();
    await store.promote('Promote', store.limitRules().defaults);
    expect(api.workspaceChangeLead).toHaveBeenCalledExactlyOnceWith('scope', expect.objectContaining({
      task: 17, command: { action: 'start', session: 24, brief: 'Promote', limits: { ...initialLimits, parallel: 3, assignments: 24 } },
    }));
  });

});

describe('an answer on the Desk',()=>{
  afterEach(()=>TestBed.resetTestingModule());
  /** Two open questions, and an engine that keeps what it is told. */
  async function desk() {
    const all=setup(), {store,api}=all, goals=new Map([[1,goal(1)],[2,goal(2)]]);
    const page=()=>ok<LeadPage>({more:false,running:[102],items:[...goals.values()].map(row=>({...card(row.task,row.task),revision:row.revision,question:row.question?card(row.task,row.task).question:null}))});
    api.workspaceLeads.mockImplementation(async()=>page());
    api.workspaceLead.mockImplementation(async(_scope,task)=>ok({goal:goals.get(task)!,problem:null,live:[{session:100+task,status:'done',agent:'opus',doing:null}]}));
    const change=(task:number,more:Partial<LeadGoal>)=>goals.set(task,{...goals.get(task)!,revision:goals.get(task)!.revision+1,...more});
    await store.refresh();
    store.showDesk('q2'); TestBed.tick();
    await vi.waitFor(()=>expect(store.goal()?.task).toBe(2));
    return {...all,change};
  }

  it('brings the next question at once and keeps the way back',async()=>{
    const {store,workspace,api,change}=await desk();
    expect(store.pick()).toBe(1);
    api.workspaceChangeLead.mockImplementationOnce(async()=>{change(2,{question:null,canUndo:true});return ok({task:2,session:102,revision:2,child:null,delivery:'queued',prompt:null});});
    expect(await store.decide({kind:'option',index:1})).toBe(true);
    expect(workspace.deskQuestion()).toBe('q1');
    expect(store.answered()).toMatchObject({task:2,question:'q2',chosen:'That',undo:true});
    expect(store.notice()).toBe('');
    api.workspaceChangeLead.mockImplementationOnce(async()=>{change(2,{question:goal(2).question,canUndo:false});return ok({task:2,session:102,revision:3,child:null,delivery:'queued',prompt:null});});
    await store.undoAnswer();
    expect(api.workspaceChangeLead).toHaveBeenLastCalledWith('scope',expect.objectContaining({task:2,revision:2,command:{action:'undo'}}));
    expect(workspace.deskQuestion()).toBe('q2');
    expect(store.answered()).toBeNull();
  });

  it('takes an answer although an agent reported in the same moment, unless the question is another one',async()=>{
    const {store,api,change}=await desk();
    const stale:BackendResult<LeadReceipt>={ok:false,error:{code:'http',status:409,reason:'stale-plan',message:'The plan changed.'}};
    api.workspaceChangeLead.mockImplementationOnce(async()=>{change(2,{next:'A worker reported back'});return stale;})
      .mockImplementationOnce(async()=>{change(2,{question:null,canUndo:true});return ok({task:2,session:102,revision:3,child:null,delivery:'queued',prompt:null});});
    expect(await store.decide({kind:'option',index:1})).toBe(true);
    for (const [index,revision] of [1,2].entries()) expect(api.workspaceChangeLead).toHaveBeenNthCalledWith(index+1,'scope',expect.objectContaining({task:2,revision}));
    expect(store.error()).toBe('');
    store.showDesk('q1'); TestBed.tick();
    await vi.waitFor(()=>expect(store.goal()?.task).toBe(1));
    api.workspaceChangeLead.mockClear().mockImplementationOnce(async()=>{change(1,{question:{...goal(1).question!,id:'other'}});return stale;});
    expect(await store.decide({kind:'option',index:1})).toBe(false);
    expect(api.workspaceChangeLead).toHaveBeenCalledOnce();
    expect(store.error()).toBe('The plan changed.');
  });

  it('preserves the pending choice and context when another agent updates the same goal',async()=>{
    const {store,change}=await desk();
    store.pick.set(0);
    store.showBranch.set(true);
    store.about.set('The keyboard path');
    change(2,{ next:'A worker reported back', question:goal(2).question });
    await store.retry();
    expect(store.pick()).toBe(0);
    expect(store.showBranch()).toBe(true);
    expect(store.about()).toBe('The keyboard path');
    store.showDesk('q1'); TestBed.tick();
    await vi.waitFor(()=>expect(store.goal()?.task).toBe(1));
    expect(store.pick()).toBe(1);
    expect(store.showBranch()).toBe(false);
    expect(store.about()).toBeNull();
  });

  it('says so when it is too late to take an answer back',async()=>{
    const {store,api,change}=await desk();
    api.workspaceChangeLead.mockImplementationOnce(async()=>{change(2,{question:null,canUndo:false});return ok({task:2,session:102,revision:2,child:null,delivery:'queued',prompt:null});});
    await store.decide({kind:'option',index:0});
    await store.undoAnswer();
    expect(api.workspaceChangeLead).toHaveBeenCalledTimes(1);
    expect(store.notice()).toContain('already finished');
  });

  it('keeps the original question open, and acknowledges only the exact reply',async()=>{
    const {store,workspace,api}=await desk();
    const talk = { id: 'one', state: 'answered' as const, text: 'Is it safe?', reply: 'Yes.', tasks: [9], at: 1 };
    const plan = goal(2);
    api.workspaceLead.mockResolvedValue(ok({goal:plan, problem:null, live:[], talks:[talk]}));
    const ask = store.ask(talk.text);
    expect(store.talk()).toMatchObject({text:talk.text,state:'waiting'});
    expect(await ask).toBe(true);
    expect(workspace.deskQuestion()).toBe('q2');
    expect(store.talk()).toMatchObject(talk);
    expect(api.workspaceChangeLead).toHaveBeenCalledWith('scope',expect.objectContaining({task:2,command:{ action:'tell',mode:'auto',text:talk.text,question:'q2' }}));
    api.workspaceLead.mockResolvedValue(ok({goal:plan,problem:null,live:[],talks:[{...talk,id:'two'}]}));
    await store.read(plan,talk);
    expect(api.workspaceChangeLead).toHaveBeenLastCalledWith('scope',expect.objectContaining({task:2, command:{action:'read',prompt:'one'}}));
    expect(store.talk()?.id).toBe('two');
  });

  it('allows independent goals to receive messages while preventing a duplicate send',async()=>{
    const {store,api}=await desk();
    let done!: (result: BackendResult<LeadReceipt>)=>void;
    api.workspaceChangeLead.mockImplementationOnce(()=>new Promise(resolve=>{done=resolve;}));
    const first = store.tell(goal(2),'Continue');
    expect(store.pending(2)).toBe(true);
    expect(await store.tell(goal(2),'Continue')).toBe(false);
    expect(await store.tell(goal(1),'Start')).toBe(true);
    expect(store.pending(2)).toBe(true);
    done(ok({task:2,session:102,revision:2,child:null,delivery:'queued',prompt:'one'}));
    expect(await first).toBe(true);
    expect(store.pending(2)).toBe(false);
  });

  it('follows what agents do without reading the plan again',async()=>{
    const {store,workspace}=await desk();
    expect(store.live().get(102)).toMatchObject({status:'running',doing:null});
    workspace.leadChanges.next(workspaceChange({doing:[{session:102,detail:'Editing a.ts'}]}));
    expect(store.live().get(102)?.doing).toBe('Editing a.ts');
    workspace.leadChanges.next(workspaceChange({doing:[]}));
    expect(store.live().get(102)?.doing).toBeNull();
    expect(store.working(store.cards().find(row=>row.task===2)!)).toBe(1);
    workspace.leadChanges.next(workspaceChange({gone:[102]}));
    expect(store.working(store.cards().find(row=>row.task===2)!)).toBe(0);
  });
});

describe('a task of a goal',()=>{
  afterEach(()=>TestBed.resetTestingModule());
  it.each([['assigned',''],['held','Yours'],['integrated','Finished'],['returned','Back with the lead'],['planned','starts this when it is ready']] as const)('says why a message cannot be sent while it is %s',async(state,reason)=>{
    const {store,workspace,api}=setup();
    api.workspaceLeads.mockResolvedValue(ok({more:false,items:[{...card(1,1),children:[{task:9,session:109,name:'Task 9'}]}]}));
    api.workspaceLead.mockResolvedValue(ok({goal:goal(1,{workers:[worker(9,state)]}),problem:null,live:[]}));
    await store.refresh();
    workspace.selected.set({taskId:9,sessionId:109}); TestBed.tick();
    await vi.waitFor(()=>expect(store.goal()).toBeTruthy());
    if (reason) expect(store.reserved()).toContain(reason); else expect(store.reserved()).toBe('');
    expect(store.canTake()).toBe(state!=='held'&&state!=='integrated');
    workspace.selected.set({taskId:9,sessionId:108});
    expect(store.reserved()).toContain('earlier conversation');
  });
});
