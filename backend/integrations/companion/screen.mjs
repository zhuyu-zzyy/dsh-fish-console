import {createMacScreenCapture} from '../../../lib/screen-capture.js';
import fs from 'node:fs';
try {
 const {region,tmp}=JSON.parse(fs.readFileSync(0,'utf8'));
 const screen=await createMacScreenCapture({temporaryRoot:tmp}).capture({region});
 process.stdout.write(JSON.stringify({image:screen.data.toString('base64'),width:screen.width,height:screen.height}));
} catch { process.exitCode=2; }
