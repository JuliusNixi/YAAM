"""Offline deletion of real native fixtures, followed by public CLI rereading.

All inputs must be synthetic probe homes inside the authorized project. The
original fixtures remain unchanged; the CLI sees only a separate cleaned copy.
"""
import argparse, hashlib, json, os, shutil, signal, sqlite3, subprocess, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT))
from engine.native_runtime_delete import retry
from engine.native_agy_delete import Message
from tests.fake_model_server import gemini


def digest(raw):return hashlib.sha256(raw).hexdigest()
def db_rows(path):
    c=sqlite3.connect(path.as_uri()+'?mode=ro',uri=True)
    try:return list(c.execute('SELECT idx,step_payload FROM steps ORDER BY idx'))
    finally:c.close()
def files(root):return {str(p.relative_to(root)):digest(p.read_bytes()) for p in root.rglob('*') if p.is_file()}


def run(args):
    out=args.output.resolve();out.mkdir(parents=True,exist_ok=False)
    source=args.source.resolve();journal=json.loads((source/'work/YAAM-data/chats/agy-parent/native-child-generations.json').read_text())
    selected, sibling=list(journal['children'].values())
    ids={selected['logicalId'],selected['activeNativeId'],*selected['retiredIds']}
    sibling_ids={sibling['logicalId'],sibling['activeNativeId'],*sibling['retiredIds']}
    owner=out/'project/YAAM-data/chats/parent';owner.mkdir(parents=True)
    homes=[];before_siblings={};before_prose={};source_hashes={}
    for original in sorted(source.glob('native-home-*')):
        source_hashes[str(original)]=files(original)
        home=owner/'tmp'/('provider-'+original.name)/'provider-antigravity-native'
        shutil.copytree(original,home,ignore=shutil.ignore_patterns('bin','mcp','cache','crashes'))
        homes.append(home)
        native=home/'.gemini/antigravity-cli'
        for database in (native/'conversations').glob('*.db'):
            rows=db_rows(database)
            if database.stem in sibling_ids:before_siblings[str(database)]=rows
            elif database.stem not in ids:
                for index,raw in rows:
                    step=Message(raw,'gemini_coder.Step')
                    for response in step.children('planner_response'):
                        for key in ('response','modified_response','thinking','raw_thinking'):
                            if response.values(key):before_prose[str(database),index,key]=response.values(key)
    (owner/'native-child-generations.json').write_text(json.dumps({'version':1,'parentChatId':'parent','children':{},'deletedNativeIds':sorted(ids)}))
    canonical=owner/'parent.json';canonical.write_text(json.dumps({'messages':[{'role':'assistant','content':'Autonomous parent prose: '+selected['logicalId']}]}));canonical_before=canonical.read_bytes()
    scope={'root':str(out/'project'),'chat_id':'parent'};pending=retry(scope)
    checks={'noPending':not pending,'canonicalUnchanged':canonical.read_bytes()==canonical_before}
    checks['siblingNativeRowsUnchanged']=all(db_rows(Path(p))==rows for p,rows in before_siblings.items())
    checks['parentAutonomousProseUnchanged']=all(Message(dict(db_rows(Path(p)))[idx],'gemini_coder.Step').children('planner_response')[0].values(key)==value for (p,idx,key),value in before_prose.items())
    marker=args.marker.encode();retained=args.retained_marker.encode()
    checks['originalDetailPhysicallyAbsent']=not any(marker in p.read_bytes() for p in owner.rglob('*') if p.is_file())
    checks['siblingDetailStillPresent']=any(retained in p.read_bytes() for p in owner.rglob('*') if p.is_file())
    checks['deletedDedicatedDBsGone']=all(not (h/'.gemini/antigravity-cli/conversations'/(i+'.db')).exists() for h in homes for i in ids)
    checks['secondRetryCompletes']=not retry(scope)
    checks['noRecoveryStages']=not list(owner.glob('.subagent-sqlite-*.tmp')) and not list(owner.glob('.subagent-agy-delete-*.tmp'))
    native=homes[-1]/'.gemini/antigravity-cli';parent=None
    for directory in (native/'brain').iterdir():
        if (directory/'.system_generated/subagents'/(sibling['activeNativeId']+'.json')).exists():parent=directory.name
    requests=[];pids=[];cli={}
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*a):pass
        def reply(self,obj):
            raw=json.dumps(obj).encode();self.send_response(200);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(raw)));self.end_headers();self.wfile.write(raw)
        def do_POST(self):
            body=json.loads(self.rfile.read(int(self.headers.get('Content-Length',0))))
            requests.append({'path':self.path,'body':body})
            if 'counttokens' in self.path.lower():self.reply({'totalTokens':10})
            else:gemini(self,body,{'text':'NATIVE_REOPEN_AFTER_ERASURE_OK'},len(requests))
    if parent and not pending:
        home=out/'reopen-home';shutil.copytree(homes[-1],home)
        config=home/'.gemini/config';config.mkdir(parents=True,exist_ok=True)
        # These are isolated test copies, never the user's configuration.
        (config/'hooks.json').write_text('{}');(config/'mcp_config.json').write_text('{"mcpServers":{}}')
        work=out/'reopen-work';work.mkdir();tmp=out/'reopen-tmp';tmp.mkdir()
        server=ThreadingHTTPServer(('127.0.0.1',0),Handler);thread=threading.Thread(target=server.serve_forever);thread.start()
        env={k:os.environ[k] for k in ('PATH','LANG','LC_ALL','SYSTEMROOT') if k in os.environ}
        env.update(HOME=str(home),TMPDIR=str(tmp),AGY_CLI_DISABLE_AUTO_UPDATE='1',GEMINI_API_KEY='fake-key',GOOGLE_GEMINI_BASE_URL=f'http://127.0.0.1:{server.server_port}')
        argv=[shutil.which('agy'),'--conversation',parent,'--input-format','stream-json','--output-format','stream-json','--print-timeout','30s']
        process=subprocess.Popen(argv,cwd=work,env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,start_new_session=True);pids.append(process.pid)
        try:
            stdout,stderr=process.communicate(json.dumps({'event':'user','message':{'content':'NATIVE_REOPEN_AFTER_ERASURE'}})+'\n',timeout=45)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid,signal.SIGTERM)
            try:stdout,stderr=process.communicate(timeout=5)
            except subprocess.TimeoutExpired:os.killpg(process.pid,signal.SIGKILL);stdout,stderr=process.communicate(timeout=5)
        finally:server.shutdown();server.server_close();thread.join(5)
        (out/'cli-stdout.jsonl').write_text(stdout);(out/'cli-stderr.txt').write_text(stderr)
        cli={'pid':process.pid,'returncode':process.returncode,'parent':parent,'argv':argv}
        checks['nativeCLIReopened']=process.returncode==0 and 'NATIVE_REOPEN_AFTER_ERASURE_OK' in stdout and any('generatecontent' in r['path'].lower() for r in requests)
        checks['nativeWireDeletedDetailAbsent']=all(args.marker not in json.dumps(r) for r in requests)
        checks['nativeWireSiblingDetailPresent']=any(args.retained_marker in json.dumps(r) for r in requests)
    else:checks['nativeCLIReopened']=False
    checks['sourceFixturesUnchanged']=all(files(Path(p))==hashes for p,hashes in source_hashes.items())
    checks['allNativePIDsGone']=all(not _alive(pid) for pid in pids)
    (out/'model-requests.jsonl').write_text(''.join(json.dumps(r)+'\n' for r in requests))
    report={'pid':os.getpid(),'checks':checks,'passed':all(checks.values()),'pending':pending,'cli':cli,'selectedIds':sorted(ids),'siblingIds':sorted(sibling_ids),'preservedProseFields':len(before_prose),'nativePids':pids,'schemaHash':digest((ROOT/'engine/native_agy_schema.json').read_bytes())}
    (out/'report.json').write_text(json.dumps(report,indent=2)+'\n');print(json.dumps(report,indent=2));return 0 if report['passed'] else 1


def _alive(pid):
    try:os.kill(pid,0);return True
    except ProcessLookupError:return False

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('--source',type=Path,required=True);p.add_argument('--output',type=Path,required=True);p.add_argument('--marker',required=True);p.add_argument('--retained-marker',required=True)
    raise SystemExit(run(p.parse_args()))
