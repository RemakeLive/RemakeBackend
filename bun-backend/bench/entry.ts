import {Hono} from "hono"
import {inspect} from "./media"
const app=new Hono()
app.post("/",async c=>{
 try{
 const {mime,width,height}=inspect(Buffer.from(await c.req.arrayBuffer()))
 return c.json([mime,width,height])
 }catch{return c.body(null,400)}
})
Bun.serve({hostname:"127.0.0.1",port:39418,fetch:app.fetch})
