import { createHmac } from "node:crypto";

const SECRET_PREFIX = "whsec_";

export function signPayload(secret: string, id:string, timestampSec: number, body: string){
    if (!secret.startsWith(SECRET_PREFIX)) {
        throw new Error("Invalid signing secret: expected whsec_ prefix");
    }

    const key = Buffer.from(secret.slice(SECRET_PREFIX.length), "base64"); //decoding the original secret from base64 encoding
    if (key.length === 0) {
        throw new Error("Invalid signing secret: empty key after Base64 decoding");
    }

    const message = `${id}.${timestampSec}.${body}`; 

    const signature = createHmac('sha256', key) //create the calc using provided algo and our key to authenticate
                    .update(message) //use that calc to use on given string
                    .digest("base64"); //complete the calculation and provide using base64 so that it could be sent via headers.

    return `v1,${signature}`;
    
}