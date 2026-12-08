// Secrets arrive on stdin. Only the audited portable codec is loaded.
import {createRecipient, seal, unseal} from '../../../lib/memory-backup/encryption.js';
import {pack, unpack} from '../../../lib/memory-backup/format.js';
let input = '';
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 36 * 1024 * 1024) process.exit(2);
}
try {
  const request = JSON.parse(input);
  let result;
  if (request.op === 'recipient') result = await createRecipient(request.password);
  else if (request.op === 'seal') result = seal(request.parts, request.recipient).toString('base64');
  else if (request.op === 'checkRecords') {
    const parts=pack(request.scope,request.instance,request.records,request.deleted);
    result=unpack(parts);
  }
  else if (request.op === 'open') {
    const {parts,recipient} = await unseal(Buffer.from(request.archive,'base64'),request.password);
    result = {recipient, data: parts.format === 'fish-independent-memory' ? parts : {legacy: unpack(parts)}};
  } else throw Error();
  process.stdout.write(JSON.stringify(result));
} catch {
  process.exitCode = 2;
}
