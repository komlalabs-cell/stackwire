import {createHash} from 'node:crypto';
import {gzip,gunzip} from 'node:zlib';
import {promisify} from 'node:util';
import {GetObjectCommand,PutObjectCommand,S3Client} from '@aws-sdk/client-s3';

export function archiveStore() {
  const {BACKUP_BUCKET:bucket,BACKUP_REGION:region,BACKUP_ACCESS_KEY_ID:accessKeyId,
    BACKUP_SECRET_ACCESS_KEY:secretAccessKey,BACKUP_ENDPOINT:endpoint}=process.env;
  if (![bucket,region,accessKeyId,secretAccessKey,endpoint].some(Boolean)) return null;
  if (!bucket || !region || !accessKeyId || !secretAccessKey || (endpoint && new URL(endpoint).protocol!=='https:'))
    throw new Error('Incomplete backup store configuration');
  return {bucket,client:new S3Client({region,endpoint,forcePathStyle:Boolean(endpoint),
    credentials:{accessKeyId,secretAccessKey},maxAttempts:2})};
}

type Store=NonNullable<ReturnType<typeof archiveStore>>;
export async function readArchive(store:Store,key:string) {
  const response=await store.client.send(new GetObjectCommand({Bucket:store.bucket,Key:key}),
    {abortSignal:AbortSignal.timeout(30000)});
  const bytes=await response.Body?.transformToByteArray();
  if (!bytes || createHash('sha256').update(bytes).digest('hex')!==response.Metadata?.sha256)
    throw new Error('Backup readback failed');
  return promisify(gunzip)(bytes,{maxOutputLength:128*1024*1024});
}

export async function writeArchive(store:Store,key:string,json:string) {
  if (Buffer.byteLength(json)>128*1024*1024) throw new Error('Snapshot exceeds archive size limit');
  const body=await promisify(gzip)(json);
  const sha256=createHash('sha256').update(body).digest('hex');
  await store.client.send(new PutObjectCommand({
    Bucket:store.bucket, Key:key, Body:body, ContentType:'application/gzip',
    ServerSideEncryption:'AES256', Metadata:{sha256}
  }),{abortSignal:AbortSignal.timeout(30000)});
  const restored=await readArchive(store,key);
  if (!restored.equals(Buffer.from(json))) throw new Error('Backup contents did not match');
  return body.length;
}
