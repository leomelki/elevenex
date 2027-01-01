import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { BackendResult, LeadCard, LeadDetail, LeadGoal, LeadPage, LeadReceipt, LeadWorker, SessionChatPage, WorkspaceChange, WorkspaceSession, WorkspaceTask } from '@elevenex/shared';
import { Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BACKEND_API } from '../backend/backend-client.service';
import { WorkspaceStore } from '../workspace/workspace.store';
import { chatItem, chatPage, workspaceChange, workspaceSession, workspaceTask } from '../testing/samples';
import { LeadStore, initialLimits, rankQuestions, replyTo } from './lead.store';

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
  const workspace = { scopeId, deskQuestion, selected, openSession, activeProject:signal('all'), leadChanges:new Subject<WorkspaceChange>(),
    taskChanges:new Subject<WorkspaceTask>(), offline:signal(false), closed:signal(false), pendingTask:signal(null), chatOpen:()=>!!selected(),
    showDesk:(id:string|null)=>{deskQuestion.set(id);selected.set(null);} };
  const task = workspaceTask(17), session = workspaceSession(24,17);
  const api = {
    workspaceLeads:vi.fn(async ():Promise<BackendResult<LeadPage>>=>ok({items:[card(1,1),card(2,2)],more:false})),
    workspaceCreateTask:vi.fn(async ()=>ok<WorkspaceTask>({...task,state:'ready'})),
    workspaceSessions:vi.fn(async ()=>ok<{items:WorkspaceSession[]}>({items:[session]})),
    sessionChatCommand:vi.fn(async ()=>ok({accepted:true})),
    workspaceChangeLead:vi.fn(async ():Promise<BackendResult<LeadReceipt>>=>ok({task:17, session:24, revision:1, child:null, delivery:'queued',prompt:'abc'})),
    workspaceLead:vi.fn<(scope:string,task:number)=>Promise<BackendResult<LeadDetail>>>(async ()=>({ok:false,error:{code:'unavailable',message:'Offline'}})),
    sessionChatRead:vi.fn(async ():Promise<BackendResult<SessionChatPage>>=>ok(chatPage())),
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

  it('does not apply an old page or send an instruction to a replacement machine',async()=>{
    const {store,workspace,api}=setup();
    await store.refresh();
    let resolve!: (result: BackendResult<WorkspaceTask>) => void;
    const waiting = new Promise<BackendResult<WorkspaceTask>>(done => { resolve = done; });
    api.workspaceCreateTask.mockImplementationOnce(()=>waiting);
    const start=store.start(1,'One change',true,initialLimits);
    workspace.scopeId.set('another');
    resolve(ok(workspaceTask(17)));
    expect(await start).toBe(false);
    expect(api.workspaceChangeLead).not.toHaveBeenCalled();
    expect(workspace.openSession).not.toHaveBeenCalled();
  });

  it.each([false,true])('starts one exact destination once, with lead = %s',async goal=>{
    const {store,workspace,api}=setup();
    store.creating.set(true);
    const start=store.start(1,'A short request',goal,initialLimits);
    expect(await store.start(1,'A short request',goal,initialLimits)).toBe(false);
    expect(await start).toBe(true);
    expect(api.workspaceCreateTask).toHaveBeenCalledTimes(1);
    expect(api.workspaceChangeLead).toHaveBeenCalledTimes(goal?1:0);
    expect(api.sessionChatCommand).toHaveBeenCalledTimes(goal?0:1);
    expect(workspace.openSession).toHaveBeenCalledWith('scope',expect.objectContaining({taskId:17,sessionId:24}));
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

  it('says so when it is too late to take an answer back',async()=>{
    const {store,api,change}=await desk();
    api.workspaceChangeLead.mockImplementationOnce(async()=>{change(2,{question:null,canUndo:false});return ok({task:2,session:102,revision:2,child:null,delivery:'queued',prompt:null});});
    await store.decide({kind:'option',index:0});
    await store.undoAnswer();
    expect(api.workspaceChangeLead).toHaveBeenCalledTimes(1);
    expect(store.notice()).toContain('already finished');
  });

  it('shows the reply to a question where it was asked, once there is one',async()=>{
    const {store,workspace,api}=await desk();
    expect(await store.ask('Is it safe?')).toBe(true);
    expect(store.asked().get('q2')).toMatchObject({text:'Is it safe?',reply:'',waiting:true});
    expect(workspace.deskQuestion()).toBe('q2');
    const stopped=()=>workspace.leadChanges.next(workspaceChange({sessions:[workspaceSession(102,2,{status:'done'})]}));
    stopped();
    await vi.waitFor(()=>expect(api.sessionChatRead).toHaveBeenCalledTimes(1));
    expect(store.asked().get('q2')?.waiting).toBe(true);
    api.sessionChatRead.mockResolvedValue(ok(chatPage({items:[chatItem('1','user','Is it safe?'),chatItem('2','assistant','Yes.')]})));
    stopped();
    await vi.waitFor(()=>expect(store.asked().get('q2')).toMatchObject({reply:'Yes.',waiting:false}));
    store.dismissAsked('q2');
    expect(store.asked().size).toBe(0);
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

it('finds the last words of the turn that answered a text',()=>{
  const items=[chatItem('1','user','Why?'),chatItem('2','assistant','Looking.'),chatItem('3','assistant','Because.'),chatItem('4','user','And then?'),chatItem('5','assistant','Nothing.')];
  expect(replyTo(chatPage({items}),' Why? ')).toBe('Because.');
  expect(replyTo(chatPage({items:items.slice(0,1)}),'Why?')).toBe('');
  expect(replyTo(chatPage({items}),'Something else')).toBe('');
});
