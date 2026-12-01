import React from 'react';
import {render, screen, cleanup, act} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {SessionInbox} from '../../src/features/office/components/SessionInbox';
afterEach(cleanup);
it('shows received input while Stop remains untouched; event ACK bridges native history and then deduplicates',async()=>{
 let listener: ((e:{event:string;payload?:unknown})=>void)|undefined;
 let accepted=false;
 const call=vi.fn(async(method:string)=>{
   expect(method).toBe('session.inbox');
   return {recipient:'target',messages:accepted?[]:[{uid:'original',message:'Important message',state:'pending',sender:{name:'Head'},lastWait:{reasons:['stopped']}}],settled:accepted?[{uid:'original',state:'sent',batchId:'batch'}]:[]};
 });
 const client={call,onEvent:(fn:typeof listener)=>{listener=fn;return ()=>{};}};
 const view=render(React.createElement(SessionInbox,{client,threadId:'target',nativeClientIds:[]}));
 await screen.findByText('Important message');expect(screen.getByText('Not yet submitted to the model')).toBeVisible();
 accepted=true;await act(async()=>listener?.({event:'office.delivery',payload:{recipientId:'target'}}));
 await screen.findByText('Native turn accepted');expect(screen.getByText('Important message')).toBeVisible();
 view.rerender(React.createElement(SessionInbox,{client,threadId:'target',nativeClientIds:['batch']}));
 expect(screen.queryByText('Important message')).toBeNull();expect(call.mock.calls.every(([method])=>method==='session.inbox')).toBe(true);
});
it('keeps uncertain model receipt explicit and never replays it',async()=>{
 const call=vi.fn(async()=>({recipient:'target',messages:[{uid:'unknown',message:'Saved input',state:'uncertain'}]}));
 render(React.createElement(SessionInbox,{client:{call},threadId:'target',nativeClientIds:[]}));
 await screen.findByText('Saved input');expect(screen.getByText('Model receipt not confirmed · Do not resend')).toBeVisible();expect(call).toHaveBeenCalledTimes(1);
});
it('keeps the first page ACK while loading another page',async()=>{
 let listener: ((e:{event:string;payload?:unknown})=>void)|undefined;let accepted=false;
 const call=vi.fn(async(_method:string, params:unknown)=>{
  const p=params as {cursor?:string};
  if(p.cursor)return {recipient:'target',messages:[{uid:'older',state:'pending',message:'Older input'}],settled:[],nextCursor:null};
  return {recipient:'target',messages:accepted?[]:[{uid:'original',state:'pending',message:'Newest input'}],settled:accepted?[{uid:'original',state:'sent',batchId:'batch'}]:[],nextCursor:'cursor'};
 });
 render(React.createElement(SessionInbox,{client:{call,onEvent:fn=>{listener=fn;return ()=>{};}},threadId:'target',nativeClientIds:[]}));
 await screen.findByText('Newest input');
 const {fireEvent}=await import('@testing-library/react');fireEvent.click(screen.getByText('Load earlier received messages'));
 await screen.findByText('Older input');accepted=true;await act(async()=>listener?.({event:'office.delivery',payload:{recipientId:'target'}}));
 await screen.findByText('Native turn accepted');expect(screen.getByText('Newest input')).toBeVisible();
});

it('distinguishes native queued from an accepted turn without submitting input',async()=>{
 const call=vi.fn(async()=>({recipient:'target',messages:[{uid:'queued',message:'Waiting in Codex',state:'queued',result:{queueId:'native-q'}}]}));
 render(React.createElement(SessionInbox,{client:{call},threadId:'target',nativeClientIds:[]}));
 await screen.findByText('Queued in Codex · Waiting to start');expect(call).toHaveBeenCalledTimes(1);
});
