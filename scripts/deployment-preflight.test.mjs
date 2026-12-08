import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const source = resolve('infra/aws');
function run({ command = 'bootstrap', argument = '--preflight-bootstrap', stack = 'existing', dataStack = 'absent', docker = 'empty', metadata = 'empty', compose = false } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'insync-deploy-guard-'));
  try {
    const bin = join(scratch, 'bin');
    const install = join(scratch, 'install');
    const log = join(scratch, 'calls');
    mkdirSync(bin); mkdirSync(install);
    if (compose) writeFileSync(join(install, 'docker-compose.yml'), 'existing-config');
    // Substitute only the fixed install location to exercise real scripts without
    // touching the test host's /opt. AWS/Docker remain subprocess boundaries.
    writeFileSync(join(scratch, 'bootstrap.sh'), readFileSync(join(source, 'bootstrap.sh'), 'utf8').replaceAll('/opt/insync', install));
    writeFileSync(join(scratch, 'deploy.sh'), readFileSync(join(source, 'deploy.sh'), 'utf8'));
    writeFileSync(join(bin, 'aws'), `#!/usr/bin/env python3
import os,sys,json
args=sys.argv[1:]
with open(os.environ['GUARD_LOG'],'a') as log: log.write('aws '+ ' '.join(args)+'\\n')
if args[:2] == ['cloudformation','describe-stacks']:
    if '--query' not in args:
        name=args[args.index('--stack-name')+1]
        state=os.environ['GUARD_STACK' if name=='InsyncServiceStack' else 'GUARD_DATA_STACK']
        if state in ('absent','modern-absent','wrong-absent','extra-absent'):
            message='An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id '+name+' does not exist'
            if state=='modern-absent': message='\\naws: [ERROR]: '+message+'\\n'
            if state=='wrong-absent': message=message.replace(name,'WrongStack')
            if state=='extra-absent': message+=' EXTRA ERROR'
            print(message,file=sys.stderr);sys.exit(255)
        if state=='denied': print('AccessDenied',file=sys.stderr);sys.exit(255)
        if state=='malformed': print('{}');sys.exit(0)
        print(json.dumps({'Stacks':[{'StackName':'InsyncServiceStack'}]}));sys.exit(0)
    print('arn:aws:dynamodb:us-east-1:123:table/metadata');sys.exit(0)
if args[:2] == ['dynamodb','scan']:
    state=os.environ['GUARD_METADATA']
    if state=='denied': sys.exit(255)
    if state=='malformed': print('{}');sys.exit(0)
    row={'Items': [], 'Count':0}
    if state=='nonempty': row={'Items':[{'PK':{'S':'doc'}}],'Count':1}
    if state=='continuation': row['LastEvaluatedKey']={'PK':{'S':'more'}}
    print(json.dumps(row));sys.exit(0)
print('UNEXPECTED MUTATION',file=sys.stderr);sys.exit(98)
`, { mode: 0o755 });
    writeFileSync(join(bin, 'docker'), `#!/usr/bin/env python3
import os,sys,json
with open(os.environ['GUARD_LOG'],'a') as log: log.write('docker '+' '.join(sys.argv[1:])+'\\n')
state=os.environ['GUARD_DOCKER']
if state=='denied': sys.exit(1)
if state=='malformed': print('not-json');sys.exit(0)
if state!='empty':
    row={'Image':'registry/other:tag','Names':'other','Labels':''}
    if state=='label': row['Labels']='com.docker.compose.service=sync'
    if state=='image': row['Image']='registry/insync-sync:old'
    if state=='name': row['Names']='renamed-sync'
    print(json.dumps(row))
`, { mode: 0o755 });
    const result = spawnSync('bash', [join(scratch, `${command}.sh`), ...(argument ? [argument] : [])], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GUARD_LOG: log, GUARD_STACK: stack, GUARD_DATA_STACK: dataStack, GUARD_DOCKER: docker, GUARD_METADATA: metadata },
      encoding: 'utf8', timeout: 10000,
    });
    let calls = ''; try { calls = readFileSync(log, 'utf8'); } catch {}
    assert.doesNotMatch(calls, /aws (s3|ssm|ecr)|docker (login|compose)|UNEXPECTED/);
    return { ...result, calls };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

for (const stack of ['existing', 'denied', 'malformed']) {
  test(`broad deploy denies ${stack} stack before builds or uploads`, () => {
    const result = run({ command: 'deploy', argument: '', stack });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /broad service rollout blocked/);
    assert.doesNotMatch(result.stdout, /Building static|Uploading|Deploying CDK/);
    assert.equal(result.calls.split('\n').filter(Boolean).length, 1);
    assert.match(result.calls, /--region us-east-1/);
  });
}
test('only explicit missing-stack result passes broad stack preflight', () => {
  const result = run({ argument: '--preflight-deploy', stack: 'absent' });
  assert.equal(result.status, 0, result.stderr);
});
test('existing compose blocks standalone bootstrap before inventory/config mutation', () => {
  const result = run({ argument: '', compose: true });
  assert.equal(result.status, 1); assert.equal(result.calls, '');
});
for (const docker of ['label', 'image', 'name', 'denied', 'malformed']) {
  test(`standalone bootstrap denies ${docker} Docker inventory (including stopped containers)`, () => {
    const result = run({ argument: '', docker });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.calls, /docker ps --all/);
    assert.doesNotMatch(result.calls, /aws/);
  });
}
for (const metadata of ['nonempty', 'continuation', 'denied', 'malformed']) {
  test(`fresh replacement host denies ${metadata} metadata before mutation`, () => {
    const result = run({ argument: '', metadata });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.calls, /dynamodb scan.*--consistent-read --limit 1/);
    assert.doesNotMatch(result.stdout, /Loading runtime|Authenticating|Writing/);
  });
}
test('empty initial installation passes both local checks', () => {
  const result = run(); assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Initial-install local service and metadata checks passed/);
});
test('non-sync containers do not prevent empty initial installation', () => {
  const result = run({ docker: 'other' }); assert.equal(result.status, 0, result.stderr);
});

for (const dataStack of ['existing', 'denied', 'malformed']) {
  test(`absent service with ${dataStack} data stack denies before any mutation`, () => {
    const result = run({ command: 'deploy', argument: '', stack: 'absent', dataStack });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /InsyncDataStack/);
    assert.equal(result.calls.split('\n').filter(Boolean).length, 2);
    assert.doesNotMatch(result.stdout, /Building static|Uploading|Deploying CDK/);
  });
}
test('unknown bootstrap arguments fail closed', () => {
  const result = run({ argument: '--override' });
  assert.equal(result.status, 1); assert.equal(result.calls, '');
});

test('modern AWS missing-stack diagnostic is accepted for both stacks', () => {
  const result = run({ argument: '--preflight-deploy', stack: 'modern-absent', dataStack: 'modern-absent' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.split('\n').filter(Boolean).length, 2);
});
for (const stack of ['wrong-absent', 'extra-absent']) {
  test(`lookalike ${stack} diagnostic cannot establish absence`, () => {
    const result = run({ argument: '--preflight-deploy', stack });
    assert.equal(result.status, 1, result.stderr);
  });
}
