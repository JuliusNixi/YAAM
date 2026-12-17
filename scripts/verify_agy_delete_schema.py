"""Verify the erasure field map against descriptors in the public AGY archive.

Development-only: requires google.protobuf. The binary is never executed.
The archive digest is pinned by the official installer manifest retained in
native_agy_schema.json; tar members are read in memory, never extracted.
"""
import argparse, hashlib, json, re, tarfile
from pathlib import Path
from google.protobuf.descriptor_pb2 import FileDescriptorProto

parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument("archive",type=Path)
args=parser.parse_args()
root=Path(__file__).resolve().parents[1]
schema=json.loads((root/"engine/native_agy_schema.json").read_text())
archive=args.archive.read_bytes()
assert hashlib.sha512(archive).hexdigest()==schema["archiveSha512"], "Official archive checksum mismatch"
with tarfile.open(args.archive) as bundle:raw=bundle.extractfile("antigravity").read()
def vint(r,i):
 n=0
 for k in range(10):
  b=r[i];i+=1;n|=(b&127)<<(7*k)
  if b<128:return n,i
 raise ValueError()
def descriptor(start):
 i=start;seen=set()
 while i<len(raw):
  end=i
  try:
   tag,j=vint(raw,i);n=tag>>3;w=tag&7
   if n not in {1,2,3,4,5,6,7,8,9,10,11,12,14}:break
   if n in {1,2,8,9,12,14} and n in seen:break
   seen.add(n)
   if w==2:size,j=vint(raw,j);i=j+size
   elif w==0:v,j=vint(raw,j);i=j
   else:break
   if i>len(raw):break
   if n in (12,14):
    d=FileDescriptorProto();d.ParseFromString(raw[start:i])
    if d.name and (d.syntax in ('proto3','proto2','editions') or d.edition):return d,raw[start:i]
  except (ValueError,IndexError):break
 return None,None
files=[]
for m in re.finditer(rb'[a-zA-Z0-9_/.-]+\.proto\x12',raw):
 candidates=[]
 for off in range(4):
  name=m.group()[off:-1];start=m.start()+off-2
  if len(name)<128 and raw[start:start+2]==b'\x0a'+bytes([len(name)]):candidates.append(start)
 if not candidates:continue
 d,b=descriptor(candidates[0])
 if d:files.append(d)
result={}
def walk(message,package):
    name=package+"."+message.name
    result[name]={field.name:[field.number,field.type,field.type_name.lstrip(".")] for field in message.field}
    for child in message.nested_type:walk(child,name)
for descriptor in files:
    for message in descriptor.message_type:walk(message,descriptor.package)
for name, fields in schema["messages"].items():
    assert result[name]==fields, "Compiled descriptor differs: "+name
print(json.dumps({"verified":True,"messages":len(schema["messages"]),"descriptors":len(files),"schemaSha256":hashlib.sha256((root/"engine/native_agy_schema.json").read_bytes()).hexdigest(),"binarySha256":hashlib.sha256(raw).hexdigest(),"archiveSha512":schema["archiveSha512"],"source":schema["source"]},indent=2))
