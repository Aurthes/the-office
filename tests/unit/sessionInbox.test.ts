import React from 'react';
import {render, screen, cleanup, act} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {ExistingSessionPanel} from '../../src/features/office/components/ExistingSessionPanel';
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

it('keeps a matched receipt hidden when a transcript reload omits its native item', async () => {
 const threadId = 'target';
 const receipt = {uid: 'original', message: 'Earlier agent input', state: 'pending'};
 const nativeItem = {id: 'native', role: 'user', content: receipt.message, clientId: 'batch'};
 let accepted = false;
 let historyEpoch = 'initial';
 let history = [{id: 'initial', role: 'assistant', content: 'Initial transcript'}];
 type Listener = (event: {event: string; payload?: unknown}) => void;
 const subscribers = new Set<Listener>();
 const client = {
  onEvent(listener: Listener) {
   subscribers.add(listener);
   return () => { subscribers.delete(listener); };
  },
  async call(method: string, params: unknown) {
   if (method === 'session.inspect') return {id: threadId, name: 'Target', status: 'idle'};
   if (method === 'session.history') return {threadId, historyEpoch, messages: history, nextCursor: null};
   if (method === 'session.inbox') {
    const {known} = params as {known: string[]};
    const settled = accepted && known.includes(receipt.uid) ? [{uid: receipt.uid, state: 'sent', batchId: 'batch'}] : [];
    return {recipient: threadId, messages: accepted ? [] : [receipt], settled};
   }
   return {};
  },
 };
 const emit = (event: string, payload: unknown) => act(async () => {
  for (const listener of subscribers) listener({event, payload});
 });
 const reload = async (epoch: string, messages: typeof history) => {
  historyEpoch = epoch;
  history = messages;
  await emit('session.historyReset', {threadId, historyEpoch});
 };

 render(React.createElement(ExistingSessionPanel, {client, threadId}));
 await screen.findByText('Initial transcript');
 expect(await screen.findByText('Not yet submitted to the model')).toBeVisible();
 accepted = true;
 await emit('office.delivery', {recipientId: threadId});
 expect(screen.getByText('Native turn accepted')).toBeVisible();
 expect(screen.getByText(receipt.message)).toBeVisible();

 await reload('with-native-item', [nativeItem]);
 expect(screen.getByText(receipt.message)).toBeVisible();
 expect(screen.queryByLabelText('Received messages')).toBeNull();

 await reload('edited-resend', [{id: 'new', role: 'user', content: 'Edited resend'}]);
 expect(screen.getByText('Edited resend')).toBeVisible();
 expect(screen.queryByText(receipt.message)).toBeNull();
 expect(screen.queryByLabelText('Received messages')).toBeNull();
});

it('shows Waiting for receipt instead of uncertain warning while a colleague message is in sending state',async()=>{
 const call=vi.fn(async()=>({recipient:'target',messages:[{uid:'colleague-send',batchId:'delivery-1',message:'Forwarded request',sender:{source:'agent',name:'Office-Head'},state:'sending'}]}));
 render(React.createElement(SessionInbox,{client:{call},threadId:'target',nativeClientIds:[]}));
 await screen.findByText('Forwarded request');
 expect(screen.getByText('Waiting for receipt…')).toBeVisible();
 expect(screen.queryByText('Model receipt not confirmed · Do not resend')).toBeNull();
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

it('renders queued human inbox entries cleanly without colleague framing, reports ownership, and deduplicates immediately on canonical clientId',async()=>{
 const onOwnedIds=vi.fn();
 const call=vi.fn(async()=>({recipient:'target',messages:[
  {uid:'human-req',message:'My queued prompt',sender:{source:'user',name:'You'},state:'pending'},
  {uid:'colleague-req',batchId:'agent-batch',message:'From teammate',sender:{source:'agent',name:'Office-Head'},state:'pending'},
 ]}));
 const view=render(React.createElement(SessionInbox,{client:{call},threadId:'target',nativeClientIds:[],onOwnedIds}));
 await screen.findByText('My queued prompt');
 expect(screen.getByText('Queued')).toBeVisible();
 expect(screen.getByText('Office-Head · Received in this conversation')).toBeVisible();
 expect(screen.getByText('Not yet submitted to the model')).toBeVisible();
 expect(screen.queryByText('You · Received in this conversation')).toBeNull();
 expect(onOwnedIds).toHaveBeenLastCalledWith('target',['human-req','agent-batch']);
 view.rerender(React.createElement(SessionInbox,{client:{call},threadId:'target',nativeClientIds:['human-req'],onOwnedIds}));
 expect(screen.queryByText('My queued prompt')).toBeNull();
 expect(screen.getByText('From teammate')).toBeVisible();
 expect(onOwnedIds).toHaveBeenLastCalledWith('target',['agent-batch']);
});
