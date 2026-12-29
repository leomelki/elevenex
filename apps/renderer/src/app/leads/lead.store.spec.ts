import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { BackendResult, LeadCard, LeadPage, WorkspaceChange, WorkspaceSession, WorkspaceTask } from '@elevenex/shared';
import { Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BACKEND_API } from '../backend/backend-client.service';
import { WorkspaceStore } from '../workspace/workspace.store';
import { workspaceSession, workspaceTask } from '../testing/samples';
import { LeadStore, initialLimits, rankQuestions } from './lead.store';

function card(task:number, blocked:number, urgent=false): LeadCard {
  return { task, project:task, session:100+task, title:'Goal ' + task, next:'Next', children:[], done:0, revision:1, paused:false,
    question:{ id:'q' + task, title:'Question', reason:'Material choice', urgent, blocked, created:task, deferred:false } };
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
    workspaceChangeLead:vi.fn(async ()=>ok({task:17, session:24, revision:1, child:null, delivery:'queued',prompt:'abc'})),
    workspaceLead:vi.fn(async ()=>({ok:false,error:{message:'Offline'}})),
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
