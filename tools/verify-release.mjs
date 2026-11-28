// Read-only exact-tree verifier. Run on a fresh extraction before testing or installation.
import {readFileSync,readdirSync,lstatSync} from 'node:fs';
import {createHash} from 'node:crypto';import {fileURLToPath} from 'node:url';import path from 'node:path';
const root=fileURLToPath(new URL('../',import.meta.url));const name='SHA256SUMS.json';
const sum=b=>createHash('sha256').update(b).digest('hex');
try{
 const file=path.join(root,name);if(!lstatSync(file).isFile())throw Error('manifest is not a regular file');
 const bytes=readFileSync(file),manifest=JSON.parse(bytes),all=new Map();
 if(manifest.format!==1||manifest.algorithm!=='SHA-256'||!Array.isArray(manifest.files))throw Error('unsupported manifest');
 const walk=(dir,base='')=>{for(const entry of readdirSync(dir,{withFileTypes:true})){const key=base+entry.name,abs=path.join(dir,entry.name);if(entry.isDirectory())walk(abs,key+'/');else if(entry.isFile()){if(key!==name)all.set(key,abs);}else throw Error('unlisted/special file: '+key);}};walk(root);
 const listed=new Set(),casefold=new Set();for(const row of manifest.files){const k=row?.path;if(typeof k!=='string'||!all.has(k)||listed.has(k)||casefold.has(k.toLowerCase()))throw Error('missing/duplicate or invalid path: '+k);listed.add(k);casefold.add(k.toLowerCase());const data=readFileSync(all.get(k));if(data.length!==row.bytes||sum(data)!==row.sha256)throw Error('checksum or length mismatch: '+k);}
 for(const key of all.keys())if(!listed.has(key))throw Error('unexpected file: '+key);
 const pkg=JSON.parse(readFileSync(path.join(root,'package.json'),'utf8'));if(manifest.version!==pkg.version)throw Error('package version mismatch');
 console.log(`${pkg.name}@${pkg.version}: ${listed.size} payload files OK; manifest SHA-256 ${sum(bytes)} (compare with the separate delivery receipt)`);
}catch(e){console.error('release verification FAILED: '+e.message);process.exitCode=1;}
