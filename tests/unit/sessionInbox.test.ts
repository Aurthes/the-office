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
 const onSwitchBlockedChange = vi.fn();
 const view=render(React.createElement(SessionInbox,{client,threadId:'target',nativeClientIds:[],onSwitchBlockedChange}));
 await screen.findByText('Important message');expect(screen.getByText('Saved · Not dispatched')).toBeVisible();
 expect(onSwitchBlockedChange).toHaveBeenLastCalledWith(false);
 accepted=true;await act(async()=>listener?.({event:'office.delivery',payload:{recipientId:'target'}}));
 await screen.findByText('Turn status unknown');
 expect(onSwitchBlockedChange).toHaveBeenLastCalledWith(false);
 expect(screen.getByText('Important message')).toBeVisible();
 view.rerender(React.createElement(SessionInbox,{client,threadId:'target',nativeClientIds:['batch']}));
 expect(screen.queryByText('Important message')).toBeNull();expect(call.mock.calls.every(([method])=>method==='session.inbox')).toBe(true);
});

it.each([true, false])('deduplicates across history resets with a confirmed native turn = %s', async confirmed => {
 const threadId = 'target';
 const receipt = {uid: 'original', message: 'Earlier agent input', state: 'pending', sender: {source: 'agent'}};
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
   if (method === 'session.history') return {threadId, historyEpoch, messages: history, nextCursor: confirmed && historyEpoch === 'initial' ? 'older' : null};
   if (method === 'session.inbox') {
    const {known} = params as {known: string[]};
    const settled = accepted && known.includes(receipt.uid) ? [{uid: receipt.uid, state: 'sent', batchId: 'batch', result: confirmed ? {turnId: 'first-turn'} : undefined}] : [];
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
 expect(await screen.findByText('Saved · Not dispatched')).toBeVisible();
 accepted = true;
 await emit('office.delivery', {recipientId: threadId});
 if (confirmed) {
  // The first user item is on an older page that has never been loaded.
  expect(screen.getByText('Initial transcript')).toBeVisible();
  expect(screen.queryByLabelText('Received messages')).toBeNull();
  expect(screen.queryByText(receipt.message)).toBeNull();
 } else {
  expect(screen.getByText('Turn status unknown')).toBeVisible();
  expect(screen.getByText(receipt.message)).toBeVisible();
 }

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
 await screen.findByText('Turn status unknown');expect(screen.getByText('Newest input')).toBeVisible();
});

it.each(['queued', 'sending', 'uncertain'])('blocks switching for %s inbox input', async state => {
 const onSwitchBlockedChange = vi.fn();
 const call = vi.fn(async () => ({recipient:'target',messages:[{uid:'input',message:'Claimed input',state}]}));
 render(React.createElement(SessionInbox,{client:{call},threadId:'target',nativeClientIds:[],onSwitchBlockedChange}));
 await screen.findByText('Claimed input');
 expect(onSwitchBlockedChange).toHaveBeenLastCalledWith(true);
});

it('distinguishes native queued from an accepted turn without submitting input',async()=>{
 const call=vi.fn(async()=>({recipient:'target',messages:[{uid:'queued',message:'Waiting in Codex',state:'queued',result:{queueId:'native-q'}}]}));
 render(React.createElement(SessionInbox,{client:{call},threadId:'target',nativeClientIds:[]}));
 await screen.findByText('Queued · Waiting to start');expect(call).toHaveBeenCalledTimes(1);
});

it('renders queued human inbox entries cleanly without colleague framing, reports ownership, and deduplicates immediately on canonical clientId',async()=>{
 const onOwnedIds=vi.fn();
 const call=vi.fn(async()=>({recipient:'target',messages:[
  {uid:'human-req',message:'My queued prompt',sender:{source:'user',name:'You'},state:'pending'},
  {uid:'colleague-req',batchId:'agent-batch',message:'From teammate',sender:{source:'agent',name:'Office-Head'},state:'pending'},
 ]}));
 const view=render(React.createElement(SessionInbox,{client:{call},threadId:'target',nativeClientIds:[],onOwnedIds}));
 await screen.findByText('My queued prompt');
 expect(screen.queryByText(/Queued ·/)).toBeNull();
 expect(screen.getByText('Office-Head · Conversation inbox')).toBeVisible();
 expect(screen.getAllByText('Saved · Not dispatched')).toHaveLength(2);
 expect(screen.queryByText('You · Conversation inbox')).toBeNull();
 expect(onOwnedIds).toHaveBeenLastCalledWith('target',['human-req','agent-batch']);
 view.rerender(React.createElement(SessionInbox,{client:{call},threadId:'target',nativeClientIds:['human-req'],onOwnedIds}));
 expect(screen.queryByText('My queued prompt')).toBeNull();
 expect(screen.getByText('From teammate')).toBeVisible();
 expect(onOwnedIds).toHaveBeenLastCalledWith('target',['agent-batch']);
});

it('shows timestamp, error, and Dismiss action on uncertain cards only and calls session.inbox.dismiss', async () => {
 const { fireEvent } = await import('@testing-library/react');
 const uncertainBatch = 'delivery-11111111-1111-4111-8111-111111111111';
 const pendingBatch = 'delivery-22222222-2222-4222-8222-222222222222';
 const sendingBatch = 'delivery-33333333-3333-4333-8333-333333333333';
 const queuedBatch = 'delivery-44444444-4444-4444-8444-444444444444';
 let dismissed = false;
 const call = vi.fn(async (method: string, params?: unknown) => {
  if (method === 'session.inbox.dismiss') {
   expect(params).toEqual({ threadId: 'target', batchId: uncertainBatch });
   dismissed = true;
   return { dismissedBatchIds: [uncertainBatch] };
  }
  return {
   recipient: 'target',
   messages: [
    ...(dismissed ? [] : [{
     uid: 'u-uncertain',
     batchId: uncertainBatch,
     deliveryBatchId: uncertainBatch,
     message: 'Stuck steer message',
     sender: { source: 'agent', name: 'Office-Head' },
     state: 'uncertain',
     timestamp: Date.UTC(2026, 11, 16, 10, 5, 0),
     error: 'Antigravity runtime disconnected',
    }]),
    { uid: 'u-pending', batchId: pendingBatch, deliveryBatchId: pendingBatch, message: 'Pending msg', state: 'pending', timestamp: Date.UTC(2026, 11, 16, 10, 6, 0) },
    { uid: 'u-sending', batchId: sendingBatch, deliveryBatchId: sendingBatch, message: 'Sending msg', state: 'sending' },
    { uid: 'u-queued', batchId: queuedBatch, deliveryBatchId: queuedBatch, message: 'Queued msg', state: 'queued' },
   ],
  };
 });

 render(React.createElement(SessionInbox, { client: { call }, threadId: 'target', nativeClientIds: [] }));
 await screen.findByText('Stuck steer message');
 expect(screen.getByText('Antigravity runtime disconnected')).toBeVisible();
 expect(document.querySelector('time[datetime="2026-12-16T10:05:00.000Z"]')).not.toBeNull();

 const dismissButtons = screen.getAllByRole('button', { name: 'Dismiss' });
 expect(dismissButtons).toHaveLength(1);

 fireEvent.click(dismissButtons[0]);
 await vi.waitFor(() => expect(screen.queryByText('Stuck steer message')).toBeNull());
 expect(call).toHaveBeenCalledWith('session.inbox.dismiss', { threadId: 'target', batchId: uncertainBatch });
 expect(screen.getByText('Pending msg')).toBeVisible();
});

it('renders bilingual escalation badges from context.escalation and escalation headers without false positives', async () => {
 const { setUiLanguage } = await import('@/lib/i18n/ui-language');
 setUiLanguage('en');
 const call = vi.fn(async () => ({
  recipient: 'target',
  messages: [
   { uid: 'esc-decision', message: 'Need sign-off on schema', sender: { source: 'agent', name: 'Maya' }, context: { escalation: { reason: 'decision', summary: 'Schema choice' } }, state: 'pending' },
   { uid: 'esc-blocker', message: '**[Escalation · blocker] From agent: Leo**\n\nSummary: CI blocked\n\nCannot access staging', sender: { source: 'agent', name: 'Leo' }, state: 'pending' },
   { uid: 'esc-risk', message: '**[Escalation · risk] From agent: Tessa (Office)**\n\nSummary: Latency risk\n\nP99 rising', sender: { source: 'agent', name: 'Tessa' }, state: 'pending' },
   { uid: 'esc-conflict', message: '**[Escalation · conflict] From agent: Owen**\n\nSummary: Merge conflict\n\nTwo PRs collide', sender: { source: 'agent', name: 'Owen' }, state: 'pending' },
   { uid: 'esc-scope', message: '**[Escalation · scope] From agent: Iris**\n\nSummary: Extra endpoint\n\nOut of phase 1', sender: { source: 'agent', name: 'Iris' }, state: 'pending' },
   { uid: 'normal-agent', message: 'Regular progress update', sender: { source: 'agent', name: 'Maya' }, state: 'pending' },
   { uid: 'user-fake', message: '**[Escalation · blocker] From agent: Spoof**\n\nNot an agent', sender: { source: 'user', name: 'You' }, state: 'pending' },
  ],
 }));
 const view = render(React.createElement(SessionInbox, { client: { call }, threadId: 'target', nativeClientIds: [] }));
 await screen.findByText('Escalation · Decision');
 expect(screen.getByText('Escalation · Blocker')).toBeVisible();
 expect(screen.getByText('Escalation · Risk')).toBeVisible();
 expect(screen.getByText('Escalation · Conflict')).toBeVisible();
 expect(screen.getByText('Escalation · Scope')).toBeVisible();
 expect(document.querySelector('[data-inbox-uid="normal-agent"] [data-escalation-badge]')).toBeNull();
 expect(document.querySelector('[data-inbox-uid="user-fake"] [data-escalation-badge]')).toBeNull();

 act(() => setUiLanguage('zh-CN'));
 view.rerender(React.createElement(SessionInbox, { client: { call }, threadId: 'target', nativeClientIds: [] }));
 expect(screen.getByText('升级 · 决策')).toBeVisible();
 expect(screen.getByText('升级 · 阻塞')).toBeVisible();
 expect(screen.getByText('升级 · 风险')).toBeVisible();
 expect(screen.getByText('升级 · 冲突')).toBeVisible();
 expect(screen.getByText('升级 · 范围')).toBeVisible();
 act(() => setUiLanguage('en'));
});

it('auto-clears confirmed escalation agent receipts with turnId (T1452 regression)', async () => {
 let listener: ((e: { event: string; payload?: unknown }) => void) | undefined;
 let accepted = false;
 const call = vi.fn(async () => ({
  recipient: 'target',
  messages: accepted ? [] : [{
   uid: 'esc-1',
   message: '**[Escalation · blocker] From agent: Leo**\n\nSummary: Blocked\n\nDetails',
   sender: { source: 'agent', name: 'Leo' },
   context: { escalation: { reason: 'blocker' } },
   state: 'pending',
  }],
  settled: accepted ? [{ uid: 'esc-1', state: 'sent', batchId: 'delivery-esc-1', result: { turnId: 'turn-esc-1' } }] : [],
 }));
 render(React.createElement(SessionInbox, {
  client: { call, onEvent: fn => { listener = fn; return () => {}; } },
  threadId: 'target',
  nativeClientIds: [],
 }));
 await screen.findByText('Escalation · Blocker');
 accepted = true;
 await act(async () => listener?.({ event: 'office.delivery', payload: { recipientId: 'target' } }));
 expect(screen.queryByText('Escalation · Blocker')).toBeNull();
 expect(screen.queryByLabelText('Received messages')).toBeNull();
});
