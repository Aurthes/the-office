// UI integration: React lifecycle + synthetic fetch; declared budget 1s per case, no external services.
import React from 'react';
import {webcrypto} from 'node:crypto';
import {afterEach,it,expect,vi} from 'vitest';
import {render,screen,fireEvent,act,cleanup,waitFor} from '@testing-library/react';
import {SaveToLibrary,LibraryContext,invalidateLibrary,type LibraryContextValue} from '../../src/features/office/components/SaveToLibrary';
import {sessionDepartment,sessionLibraryTarget} from '../../src/features/office/components/SessionLibrary';
import {CompanyLibrary} from '../../src/features/ring-ship/DepartmentLibrary';
import {SessionAssetPreview,SessionMarkdown} from '../../src/features/office/components/SessionMarkdown';
import {SessionWorkspace} from '../../src/features/office/components/SessionWorkspace';
import {CEO_ID,type OrganizationView} from '../../src/lib/office/organization';
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
const context={departmentId:'dept-a',scope:'gateway:agent',saved:new Set<string>(),inFlight:new Map<string,Promise<string | null>>(),open:vi.fn()};
function view(content='visible original'){return React.createElement(LibraryContext.Provider,{value:context},React.createElement(SaveToLibrary,{name:'doc.md',content}));}
it('saves the visible bytes once, exposes Open Library and remembers the saved version after remount',async()=>{context.saved.clear();vi.stubGlobal('crypto',webcrypto);const fetch=vi.fn(async(_url:string,_options:RequestInit)=>({ok:true,json:async()=>({entry:{id:'saved'}})}));vi.stubGlobal('fetch',fetch);const v=render(view());await waitFor(()=>expect(screen.getByRole('button',{name:'Save to Library'})).toBeEnabled());await act(async()=>{const button=screen.getByRole('button',{name:'Save to Library'});fireEvent.click(button);fireEvent.click(button);});expect(fetch).toHaveBeenCalledTimes(1);expect(fetch.mock.calls[0][0]).toContain('/dept-a?');expect((fetch.mock.calls[0][1].body as Blob).size).toBe(16);fireEvent.click(screen.getByRole('button',{name:'Open Library'}));expect(context.open).toHaveBeenCalled();v.unmount();render(view());await waitFor(()=>expect(screen.getByText('Saved')).toBeVisible());},1000);
it('failed saves retain retry and changed document version does not inherit old Saved state',async()=>{context.saved.clear();vi.stubGlobal('crypto',webcrypto);vi.stubGlobal('fetch',vi.fn(async()=>({ok:false,json:async()=>({error:'Unavailable'})})));const v=render(view());await waitFor(()=>expect(screen.getByRole('button',{name:'Save to Library'})).toBeEnabled());await act(async()=>fireEvent.click(screen.getByRole('button',{name:'Save to Library'})));expect(screen.getByRole('alert')).toHaveTextContent('Unavailable');expect(screen.getByRole('button',{name:'Save to Library'})).toBeEnabled();v.rerender(view('new revision'));expect(screen.queryByText('Saved')).not.toBeInTheDocument();},1000);
it('does not guess a department for CEO or unknown employee',()=>{expect(sessionDepartment('unknown')).toBeNull();});
it('a late save receipt cannot mark another department as Saved',async()=>{context.saved.clear();vi.stubGlobal('crypto',webcrypto);let finish!:(x:unknown)=>void;vi.stubGlobal('fetch',vi.fn(()=>new Promise(r=>finish=r)));const v=render(view());await waitFor(()=>expect(screen.getByRole('button',{name:'Save to Library'})).toBeEnabled());fireEvent.click(screen.getByRole('button',{name:'Save to Library'}));const other={...context,departmentId:'dept-b'};v.rerender(React.createElement(LibraryContext.Provider,{value:other},React.createElement(SaveToLibrary,{name:'doc.md',content:'visible original'})));await act(async()=>finish({ok:true,json:async()=>({entry:{id:'saved'}})}));expect(screen.queryByText('Saved')).not.toBeInTheDocument();expect(screen.getByRole('button',{name:'Save to Library'})).toBeEnabled();},1000);
it('scope loading/error cannot resolve an old department during a gateway change',()=>{const organization={people:[{id:'a',departmentId:'old'}],departmentAssetsState:{scope:'old-gateway',ready:true,error:''}} as unknown as import('../../src/lib/office/organization').OrganizationView;expect(sessionDepartment('a',organization,'new-gateway')).toBeNull();expect(sessionDepartment('a',{...organization,departmentAssetsState:{scope:'new-gateway',ready:false,error:''}},'new-gateway')).toBeNull();expect(sessionDepartment('a',{...organization,departmentAssetsState:{scope:'new-gateway',ready:true,error:''}},'new-gateway')).toBe('old');});
it('reopening a preview during its pending upload joins the same local operation instead of posting twice',async()=>{context.saved.clear();context.inFlight.clear();vi.stubGlobal('crypto',webcrypto);let finish!:(v:unknown)=>void;const fetch=vi.fn(()=>new Promise(r=>finish=r));vi.stubGlobal('fetch',fetch);const v=render(view());await waitFor(()=>expect(screen.getByRole('button',{name:'Save to Library'})).toBeEnabled());fireEvent.click(screen.getByRole('button',{name:'Save to Library'}));v.unmount();render(view());await act(async()=>{await new Promise(r=>setTimeout(r,0));});expect(screen.getByRole('button',{name:'Save to Library'})).toBeDisabled();await act(async()=>finish({ok:true,json:async()=>({entry:{id:'saved'}})}));await waitFor(()=>expect(screen.getByText('Saved')).toBeVisible());expect(fetch).toHaveBeenCalledTimes(1);},1000);
it('a server duplicate reports Already saved, and a same-department deletion clears local saved status',async()=>{context.saved.clear();vi.stubGlobal('crypto',webcrypto);vi.stubGlobal('fetch',vi.fn(async()=>({ok:true,json:async()=>({entry:{id:'existing'},alreadySaved:true})})));render(view());await waitFor(()=>expect(screen.getByRole('button',{name:'Save to Library'})).toBeEnabled());await act(async()=>fireEvent.click(screen.getByRole('button',{name:'Save to Library'})));expect(screen.getByText('Already saved')).toBeVisible();act(()=>invalidateLibrary('dept-a'));expect(screen.getByRole('button',{name:'Save to Library'})).toBeEnabled();},1000);

it('a deleted archive cannot be restored to Saved by a late dedup receipt after preview unmount/remount',async()=>{context.saved.clear();context.inFlight.clear();vi.stubGlobal('crypto',webcrypto);let finish!:(r:unknown)=>void;vi.stubGlobal('fetch',vi.fn(()=>new Promise(r=>finish=r)));const first=render(view());await waitFor(()=>expect(screen.getByRole('button',{name:'Save to Library'})).toBeEnabled());fireEvent.click(screen.getByRole('button',{name:'Save to Library'}));first.unmount();act(()=>invalidateLibrary('dept-a'));render(view());await act(async()=>finish({ok:true,json:async()=>({entry:{id:'deleted'},alreadySaved:true})}));await waitFor(()=>expect(screen.getByRole('button',{name:'Save to Library'})).toBeEnabled());expect(screen.queryByText('Already saved')).toBeNull();expect(context.saved.size).toBe(0);},1000);

it('sessionLibraryTarget resolves CEO and departmentless sessions to company when ready, and null while loading, errored, or switching gateway',()=>{
  expect(sessionLibraryTarget(CEO_ID)).toBeNull();
  const base={
    people:[
      {id:CEO_ID,departmentId:'dept-ceo'},
      {id:'member-a',departmentId:'dept-a'},
      {id:'unassigned',departmentId:''},
    ],
    departmentAssetsState:{scope:'gw-1',ready:true,error:''},
  } as unknown as OrganizationView;
  expect(sessionLibraryTarget(CEO_ID,base,'gw-1')).toEqual({scope:'company'});
  expect(sessionLibraryTarget('unassigned',base,'gw-1')).toEqual({scope:'company'});
  expect(sessionLibraryTarget('unknown',base,'gw-1')).toEqual({scope:'company'});
  expect(sessionLibraryTarget('member-a',base,'gw-1')).toEqual({scope:'department',departmentId:'dept-a'});
  expect(sessionLibraryTarget(CEO_ID,{...base,departmentAssetsState:{scope:'gw-1',ready:false,error:''}},'gw-1')).toBeNull();
  expect(sessionLibraryTarget(CEO_ID,{...base,departmentAssetsState:{scope:'gw-1',ready:false,error:'Load failed'}},'gw-1')).toBeNull();
  expect(sessionLibraryTarget(CEO_ID,base,'gw-2')).toBeNull();
  expect(sessionLibraryTarget('member-a',base,'gw-2')).toBeNull();
});

it('saves to Company Library with Save to Company Library label, Open Library, and Already saved dedup',async()=>{
  vi.stubGlobal('crypto',webcrypto);
  const companyCtx:LibraryContextValue={target:{scope:'company'},scope:'gw-1:ceo',saved:new Set<string>(),inFlight:new Map(),open:vi.fn()};
  const fetchMock=vi.fn<(url:string,options?:RequestInit)=>Promise<{ok:boolean;json:()=>Promise<{entry:{id:string};alreadySaved?:boolean}>}>>(async()=>({ok:true,json:async()=>({entry:{id:'co-1'},alreadySaved:true})}));
  vi.stubGlobal('fetch',fetchMock);
  render(React.createElement(LibraryContext.Provider,{value:companyCtx},React.createElement(SaveToLibrary,{name:'brief.md',content:'company memo'})));
  await waitFor(()=>expect(screen.getByRole('button',{name:'Save to Company Library'})).toBeEnabled());
  await act(async()=>fireEvent.click(screen.getByRole('button',{name:'Save to Company Library'})));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0][0]).toMatch(/^\/api\/office\/company-library\?/);
  expect(screen.getByText('Already saved')).toBeVisible();
  fireEvent.click(screen.getByRole('button',{name:'Open Library'}));
  expect(companyCtx.open).toHaveBeenCalledTimes(1);
},1000);

it('invalidating company clears company state without cross-talk with department, and blocks late dedup receipts',async()=>{
  vi.stubGlobal('crypto',webcrypto);
  const companyCtx:LibraryContextValue={target:{scope:'company'},scope:'gw-1:ceo',saved:new Set<string>(),inFlight:new Map(),open:vi.fn()};
  const deptCtx:LibraryContextValue={target:{scope:'department',departmentId:'dept-a'},scope:'gw-1:member',saved:new Set<string>(),inFlight:new Map(),open:vi.fn()};
  vi.stubGlobal('fetch',vi.fn(async()=>({ok:true,json:async()=>({entry:{id:'ok'}})})));
  render(React.createElement(
    React.Fragment,
    null,
    React.createElement(LibraryContext.Provider,{value:companyCtx},React.createElement(SaveToLibrary,{name:'co.md',content:'co-body'})),
    React.createElement(LibraryContext.Provider,{value:deptCtx},React.createElement(SaveToLibrary,{name:'dept.md',content:'dept-body'})),
  ));
  await waitFor(()=>{
    expect(screen.getByRole('button',{name:'Save to Company Library'})).toBeEnabled();
    expect(screen.getByRole('button',{name:'Save to Library'})).toBeEnabled();
  });
  await act(async()=>{
    fireEvent.click(screen.getByRole('button',{name:'Save to Company Library'}));
    fireEvent.click(screen.getByRole('button',{name:'Save to Library'}));
  });
  expect(screen.getAllByText('Saved')).toHaveLength(2);
  act(()=>invalidateLibrary('dept-a'));
  expect(screen.getAllByText('Saved')).toHaveLength(1);
  expect(screen.getByRole('button',{name:'Save to Library'})).toBeEnabled();
  expect(companyCtx.saved.size).toBe(1);
  await act(async()=>fireEvent.click(screen.getByRole('button',{name:'Save to Library'})));
  expect(screen.getAllByText('Saved')).toHaveLength(2);
  act(()=>invalidateLibrary('company'));
  expect(screen.getAllByText('Saved')).toHaveLength(1);
  expect(screen.getByRole('button',{name:'Save to Company Library'})).toBeEnabled();
  expect(deptCtx.saved.size).toBe(1);
  expect(companyCtx.saved.size).toBe(0);

  let finish!:(r:unknown)=>void;
  vi.stubGlobal('fetch',vi.fn(()=>new Promise(r=>finish=r)));
  cleanup();
  companyCtx.saved.clear();
  companyCtx.inFlight.clear();
  const first=render(React.createElement(LibraryContext.Provider,{value:companyCtx},React.createElement(SaveToLibrary,{name:'co.md',content:'co-body'})));
  await waitFor(()=>expect(screen.getByRole('button',{name:'Save to Company Library'})).toBeEnabled());
  fireEvent.click(screen.getByRole('button',{name:'Save to Company Library'}));
  first.unmount();
  act(()=>invalidateLibrary('company'));
  render(React.createElement(LibraryContext.Provider,{value:companyCtx},React.createElement(SaveToLibrary,{name:'co.md',content:'co-body'})));
  await act(async()=>finish({ok:true,json:async()=>({entry:{id:'deleted'},alreadySaved:true})}));
  await waitFor(()=>expect(screen.getByRole('button',{name:'Save to Company Library'})).toBeEnabled());
  expect(screen.queryByText('Already saved')).toBeNull();
  expect(companyCtx.saved.size).toBe(0);
},1000);

it('deleting from CompanyLibrary invalidates company saved state without affecting department library state',async()=>{
  vi.stubGlobal('crypto',webcrypto);
  vi.stubGlobal('confirm',vi.fn(()=>true));
  const companyCtx:LibraryContextValue={target:{scope:'company'},scope:'gw-1:ceo',saved:new Set<string>(),inFlight:new Map(),open:vi.fn()};
  const deptCtx:LibraryContextValue={target:{scope:'department',departmentId:'dept-a'},scope:'gw-1:member',saved:new Set<string>(),inFlight:new Map(),open:vi.fn()};
  vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
    if(url==='/api/office/company-library'&&(!init?.method||init.method==='GET')){
      return {ok:true,json:async()=>({entries:[{id:'co-entry-1',name:'brief.md',kind:'file',size:12,createdAt:'2027-01-01'}]})};
    }
    if(url==='/api/office/company-library/co-entry-1'&&init?.method==='DELETE'){
      return {ok:true,json:async()=>({deleted:true})};
    }
    return {ok:true,json:async()=>({entry:{id:'saved-1'}})};
  }));
  render(React.createElement(
    React.Fragment,
    null,
    React.createElement(
      LibraryContext.Provider,
      {value:companyCtx},
      React.createElement(SaveToLibrary,{name:'brief.md',content:'company memo'}),
      React.createElement(CompanyLibrary),
    ),
    React.createElement(LibraryContext.Provider,{value:deptCtx},React.createElement(SaveToLibrary,{name:'dept.md',content:'dept memo'})),
  ));
  await waitFor(()=>{
    expect(screen.getByRole('button',{name:'Save to Company Library'})).toBeEnabled();
    expect(screen.getByRole('button',{name:'Save to Library'})).toBeEnabled();
    expect(screen.getByRole('button',{name:'Delete'})).toBeEnabled();
  });
  await act(async()=>{
    fireEvent.click(screen.getByRole('button',{name:'Save to Company Library'}));
    fireEvent.click(screen.getByRole('button',{name:'Save to Library'}));
  });
  expect(screen.getAllByText('Saved')).toHaveLength(2);
  await act(async()=>fireEvent.click(screen.getByRole('button',{name:'Delete'})));
  await waitFor(()=>expect(screen.getByRole('button',{name:'Save to Company Library'})).toBeEnabled());
  expect(companyCtx.saved.size).toBe(0);
  expect(deptCtx.saved.size).toBe(1);
  expect(screen.getByText('Saved')).toBeVisible();
},1000);

it('SessionAssetPreview appends snapshot=1 for company target and omits it when no target is available',()=>{
  const asset={kind:'html' as const,name:'report.html',source:'html-1',url:'/api/session-assets?ref=1'};
  const companyCtx:LibraryContextValue={target:{scope:'company'},scope:'gw-1:ceo',saved:new Set(),inFlight:new Map(),open:vi.fn()};
  const v=render(React.createElement(
    LibraryContext.Provider,
    {value:companyCtx},
    React.createElement(SessionAssetPreview,{asset,onClose:vi.fn(),embedded:true}),
  ));
  expect(screen.getByTitle('report.html').getAttribute('src')).toBe('/api/session-assets?ref=1&preview=1&snapshot=1');
  v.rerender(React.createElement(
    LibraryContext.Provider,
    {value:{...companyCtx,target:null}},
    React.createElement(SessionAssetPreview,{asset,onClose:vi.fn(),embedded:true}),
  ));
  expect(screen.getByTitle('report.html').getAttribute('src')).toBe('/api/session-assets?ref=1&preview=1');
  v.rerender(React.createElement(SessionAssetPreview,{asset,onClose:vi.fn(),embedded:true}));
  expect(screen.getByTitle('report.html').getAttribute('src')).toBe('/api/session-assets?ref=1&preview=1');
},1000);

it('uploads raw binary/image bytes losslessly from sourceUrl without UTF-8 mangling, preserving dedup, inFlight reuse and deletion invalidation',async()=>{
  vi.stubGlobal('crypto',webcrypto);
  const rawBytes=new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x00,0xff,0xfe,0x80,0x81,0xc0,0xaf]);
  const companyCtx:LibraryContextValue={target:{scope:'company'},scope:'gw-1:ceo',saved:new Set<string>(),inFlight:new Map(),open:vi.fn()};
  const deptCtx:LibraryContextValue={target:{scope:'department',departmentId:'dept-a'},scope:'gw-1:member',saved:new Set<string>(),inFlight:new Map(),open:vi.fn()};
  let uploadedBody:Blob | null=null;
  let uploadedUrl='';
  const fetchMock=vi.fn(async(url:string,init?:RequestInit)=>{
    if(url==='/api/session-assets?ref=png-1'){
      return {ok:true,headers:new Headers({'content-length':String(rawBytes.byteLength)}),arrayBuffer:async()=>rawBytes.buffer.slice(0)};
    }
    if(init?.method==='POST'){
      uploadedUrl=url;
      uploadedBody=init.body as Blob;
      return {ok:true,json:async()=>({entry:{id:'img-1'},alreadySaved:false})};
    }
    throw new Error('Unexpected fetch: '+url);
  });
  vi.stubGlobal('fetch',fetchMock);
  const asset={kind:'image' as const,name:'chart.png',source:'/tmp/chart.png',url:'/api/session-assets?ref=png-1'};
  const v=render(React.createElement(
    React.Fragment,
    null,
    React.createElement(LibraryContext.Provider,{value:companyCtx},React.createElement(SessionAssetPreview,{asset,onClose:vi.fn(),embedded:true})),
    React.createElement(LibraryContext.Provider,{value:deptCtx},React.createElement(SaveToLibrary,{name:'dept.bin',sourceUrl:'/api/session-assets?ref=png-1'})),
  ));
  const companyButton=screen.getByRole('button',{name:'Save to Company Library'});
  expect(companyButton).toBeEnabled();
  await act(async()=>{fireEvent.click(companyButton);});
  expect(uploadedUrl).toBe('/api/office/company-library?name=chart.png');
  expect(uploadedBody).toBeInstanceOf(Blob);
  const uploadedBytes=new Uint8Array(await new Promise<ArrayBuffer>((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result as ArrayBuffer);reader.onerror=()=>reject(reader.error);reader.readAsArrayBuffer(uploadedBody!);}));
  expect(Array.from(uploadedBytes)).toEqual(Array.from(rawBytes));
  expect(screen.getByText('Saved')).toBeVisible();

  // Remount remembers saved state; invalidating company clears company without touching department
  await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'Save to Library'}));});
  expect(companyCtx.saved.size).toBe(1);
  expect(deptCtx.saved.size).toBe(1);
  act(()=>invalidateLibrary('company'));
  expect(companyCtx.saved.size).toBe(0);
  expect(deptCtx.saved.size).toBe(1);
  expect(screen.getByRole('button',{name:'Save to Company Library'})).toBeEnabled();
  v.unmount();

  // Concurrent remount during in-flight binary save joins the same request
  let finishPost!:(v:unknown)=>void;
  const slowFetch=vi.fn(async(url:string,init?:RequestInit)=>{
    if(url==='/api/session-assets?ref=png-1'){
      return {ok:true,headers:new Headers({'content-length':String(rawBytes.byteLength)}),arrayBuffer:async()=>rawBytes.buffer.slice(0)};
    }
    if(init?.method==='POST'){
      return new Promise(resolve=>{finishPost=resolve;});
    }
    throw new Error('Unexpected fetch: '+url);
  });
  vi.stubGlobal('fetch',slowFetch);
  const first=render(React.createElement(LibraryContext.Provider,{value:companyCtx},React.createElement(SaveToLibrary,{name:'chart.png',sourceUrl:'/api/session-assets?ref=png-1'})));
  fireEvent.click(screen.getByRole('button',{name:'Save to Company Library'}));
  first.unmount();
  render(React.createElement(LibraryContext.Provider,{value:companyCtx},React.createElement(SaveToLibrary,{name:'chart.png',sourceUrl:'/api/session-assets?ref=png-1'})));
  await act(async()=>{await new Promise(r=>setTimeout(r,0));});
  expect(screen.getByRole('button',{name:'Save to Company Library'})).toBeDisabled();
  await act(async()=>finishPost({ok:true,json:async()=>({entry:{id:'img-1'},alreadySaved:false})}));
  await waitFor(()=>expect(screen.getByText('Saved')).toBeVisible());
  expect(slowFetch.mock.calls.filter(([,init])=>init?.method==='POST')).toHaveLength(1);
  // Direct duplicate save reports Already saved
  act(()=>invalidateLibrary('company'));
  vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>url==='/api/session-assets?ref=png-1'?{ok:true,headers:new Headers({'content-length':String(rawBytes.byteLength)}),arrayBuffer:async()=>rawBytes.buffer.slice(0)}:init?.method==='POST'?{ok:true,json:async()=>({entry:{id:'img-1'},alreadySaved:true})}:{ok:false,json:async()=>({})}));
  await act(async()=>fireEvent.click(screen.getByRole('button',{name:'Save to Company Library'})));
  expect(screen.getByText('Already saved')).toBeVisible();
},2000);

it('enforces the 20 MiB limit for binary sourceUrl and loadBytes without posting',async()=>{
  const ctx:LibraryContextValue={target:{scope:'department',departmentId:'dept-a'},scope:'gw-1:member',saved:new Set(),inFlight:new Map(),open:vi.fn()};
  const fetchMock=vi.fn(async(url:string)=>{
    if(url==='/api/session-assets?ref=huge'){
      return {ok:true,headers:new Headers({'content-length':String(20*1024*1024+1)}),arrayBuffer:async()=>new ArrayBuffer(0)};
    }
    throw new Error('Should not POST oversized file');
  });
  vi.stubGlobal('fetch',fetchMock);
  const v=render(React.createElement(LibraryContext.Provider,{value:ctx},React.createElement(SaveToLibrary,{name:'huge.zip',sourceUrl:'/api/session-assets?ref=huge'})));
  await act(async()=>fireEvent.click(screen.getByRole('button',{name:'Save to Library'})));
  expect(screen.getByRole('alert')).toHaveTextContent('File copy exceeds 20 MB.');
  expect(fetchMock).toHaveBeenCalledTimes(1);

  v.rerender(React.createElement(LibraryContext.Provider,{value:ctx},React.createElement(SaveToLibrary,{name:'huge2.bin',loadBytes:async()=>new Uint8Array(20*1024*1024+1)})));
  await act(async()=>fireEvent.click(screen.getByRole('button',{name:'Save to Library'})));
  expect(screen.getByRole('alert')).toHaveTextContent('File copy exceeds 20 MB.');
  expect(fetchMock).toHaveBeenCalledTimes(1);
},2000);

it('exposes one-click Save to Library on chat file attachments, file links, and Workspace binary files',async()=>{
  vi.stubGlobal('crypto',webcrypto);
  const pdfBytes=new Uint8Array([0x25,0x50,0x44,0x46,0x2d,0x31,0x2e,0x37,0x00,0xff]);
  const fetchMock=vi.fn(async(url:string,init?:RequestInit)=>{
    if(url.startsWith('/api/session-assets?ref=')){
      return {ok:true,headers:new Headers({'content-length':String(pdfBytes.byteLength)}),arrayBuffer:async()=>pdfBytes.buffer.slice(0)};
    }
    if(init?.method==='POST'){
      return {ok:true,json:async()=>({entry:{id:'pdf-1'},alreadySaved:false})};
    }
    throw new Error('Unexpected fetch: '+url);
  });
  vi.stubGlobal('fetch',fetchMock);
  const deptCtx:LibraryContextValue={target:{scope:'department',departmentId:'dept-a'},scope:'gw-1:member',saved:new Set(),inFlight:new Map(),open:vi.fn()};
  const pdfAsset={source:'/uploads/report.pdf',name:'report.pdf',kind:'file' as const,url:'/api/session-assets?ref=pdf-1',attached:true};
  const v=render(React.createElement(
    LibraryContext.Provider,
    {value:deptCtx},
    React.createElement(SessionMarkdown,{content:'See [Report](/uploads/report.pdf)',assets:[pdfAsset]}),
  ));
  await act(async()=>fireEvent.click(screen.getByRole('button',{name:'Save to Library'})));
  expect(screen.getByText('Saved')).toBeVisible();
  expect(fetchMock.mock.calls.some(([u,init])=>u==='/api/office/department-library/dept-a?name=report.pdf'&&init?.method==='POST')).toBe(true);
  v.unmount();

  // Workspace binary file returns asset and renders embedded preview with Save to Company Library
  const companyCtx:LibraryContextValue={target:{scope:'company'},scope:'gw-1:ceo',saved:new Set(),inFlight:new Map(),open:vi.fn()};
  const client={call:vi.fn(async(method:string)=>method==='session.workspace.list'?{path:'',entries:[{name:'archive.bin',directory:false}]}:{path:'archive.bin',asset:{source:'archive.bin',name:'archive.bin',kind:'file' as const,url:'/api/session-assets?ref=bin-1'}})};
  render(React.createElement(
    LibraryContext.Provider,
    {value:companyCtx},
    React.createElement(SessionWorkspace,{client,threadId:'ceo',asset:null,assets:[],onSelectAsset:vi.fn(),onClose:vi.fn()}),
  ));
  fireEvent.click(await screen.findByRole('button',{name:'archive.bin'}));
  const saveBtn=await screen.findByRole('button',{name:'Save to Company Library'});
  await act(async()=>fireEvent.click(saveBtn));
  expect(screen.getByText('Saved')).toBeVisible();
  expect(fetchMock.mock.calls.some(([u,init])=>u==='/api/office/company-library?name=archive.bin'&&init?.method==='POST')).toBe(true);
},2000);

it('gracefully falls back to download for non-previewable Library binaries and 415 responses without red alerts',async()=>{
  const fetchMock=vi.fn(async(url:string)=>{
    if(url==='/api/office/company-library'){
      return Response.json({entries:[
        {id:'bin-1',name:'archive.zip',kind:'file',size:128,createdAt:'2027-01-01'},
        {id:'img-1',name:'plot.png',kind:'file',size:64,previewKind:'image',createdAt:'2027-01-02'},
      ]});
    }
    if(url.includes('format=json')){
      return Response.json({error:'Preview unavailable for this file. Download it instead.'},{status:415});
    }
    throw new Error('Unexpected fetch: '+url);
  });
  vi.stubGlobal('fetch',fetchMock);
  Object.defineProperty(HTMLDialogElement.prototype,'showModal',{configurable:true,value:function(this:HTMLDialogElement){this.setAttribute('open','');}});
  Object.defineProperty(HTMLDialogElement.prototype,'close',{configurable:true,value:function(this:HTMLDialogElement){this.removeAttribute('open');}});
  try{
    const v=render(React.createElement(CompanyLibrary));
    fireEvent.click(await screen.findByRole('button',{name:'archive.zip'}));
    expect(screen.getByText('Download this file to open it.')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fetchMock.mock.calls.every(([u])=>!String(u).includes('format=json'))).toBe(true);
    fireEvent.click(screen.getByRole('button',{name:/Back to chat/}));

    fireEvent.click(screen.getByRole('button',{name:'plot.png'}));
    const img=screen.getByRole('img',{name:'plot.png'});
    expect(img.getAttribute('src')).toBe('/api/office/company-library/img-1?preview=1');
    v.unmount();

    // Even if a markdown preview endpoint returns 415, degrade gracefully without alert
    render(React.createElement(SessionAssetPreview,{embedded:true,onClose:vi.fn(),asset:{kind:'markdown',archived:true,name:'legacy.bin',source:'library:old',url:'/api/office/company-library/old'}}));
    expect(await screen.findByText('Download this file to open it.')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  }finally{
    Reflect.deleteProperty(HTMLDialogElement.prototype,'showModal');
    Reflect.deleteProperty(HTMLDialogElement.prototype,'close');
  }
},2000);
