// Browser delivery only: the user's existing Chrome login, without profile or cookie copying.
import{readFile,writeFile,mkdir}from'node:fs/promises';import{join}from'node:path';import os from'node:os';
import{execFile}from'node:child_process';import{promisify}from'node:util';import{tunnelResponds}from'./colab-runtime-watch.mjs';
const home=join(os.homedir(),'.colab-harness'),config=JSON.parse(await readFile(join(home,'config.json'),'utf8'));
const args=process.argv.slice(2),session=args[args.indexOf('--session')+1],gpu=args[args.indexOf('--gpu')+1];
if(!/^[\w-]{1,40}$/.test(session)||!['A100','L4','T4','G4','CPU'].includes(gpu))throw Error('Invalid Chrome start scope');
const notebook=process.env.COLAB_NOTEBOOK??config.notebook;if(!/^https:\/\/colab\.research\.google\.com\//.test(notebook))throw Error('Notebook URL required');
const dir=join(home,'chrome-start',session+'-'+Date.now());await mkdir(dir,{recursive:true,mode:0o700});
const schema={type:'object',additionalProperties:false,required:['url','error'],properties:{url:{type:['string','null']},error:{type:['string','null']}}};
const prompt=`Use only the Chrome integration and only this notebook: ${notebook}. The user explicitly authorizes automatic recovery of this private Colab job. Open this notebook in their existing logged-in Chrome, preserving other tabs. Select accelerator ${gpu} (G4 is distinct from L4), run all cells, handle normal run-anyway and existing-secret-access prompts, wait for a NEW live trycloudflare harness URL in the output. Never read, type or print credentials, account identifiers or secret values. Do not terminate other sessions. Leave this notebook tab open. Return url and null error, or null url and precise blocker. No filesystem, shell, other pages or model delegation.`;
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/(API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET|ANTHROPIC_BASE_URL|CLAUDECODE|CLAUDE_CODE_OAUTH_TOKEN)/i.test(k)));
const schemaFile=join(dir,'schema.json'),resultFile=join(dir,'result.json');
await writeFile(schemaFile,JSON.stringify(schema),{mode:0o600});
const arguments_=['exec','--ignore-user-config','--skip-git-repo-check','--disable','memories','--disable','multi_agent','--disable','shell_tool',
 '--sandbox','read-only','-c','approval_policy="never"','-c','model_reasoning_effort="medium"',
 '-c',`mcp_servers.chrome.command=${JSON.stringify(config.chrome_executable??'claude')}`,
 '-c','mcp_servers.chrome.args=["--claude-in-chrome-mcp"]','-c','mcp_servers.chrome.required=true',
 '-c','mcp_servers.chrome.tool_timeout_sec=120','-C',dir,'-m',config.chrome_agent_model??'gpt-6.1-sol','--json',
 '--output-schema',schemaFile,'-o',resultFile,prompt];
const r=await promisify(execFile)(config.chrome_agent_executable??'codex',arguments_,{env,timeout:480000,maxBuffer:8*1024*1024});
await writeFile(join(dir,'agent.jsonl'),r.stdout,{mode:0o600});
const output=JSON.parse(await readFile(resultFile,'utf8'));
if(!output?.url||!/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(output.url)||!await tunnelResponds(output.url))throw Error('Chrome starter failed: '+(output?.error??'no verified live URL'));
await writeFile(join(home,session==='default'?'last-start.json':`last-start-${session}.json`),JSON.stringify({url:output.url,gpu,started:new Date().toISOString(),starter:'chrome'})+'\n',{mode:0o600});console.log('runtime up: '+output.url);
