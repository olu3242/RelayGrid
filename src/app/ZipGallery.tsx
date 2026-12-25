"use client";
import {useState,useEffect} from "react";

const slides=[
 ["handoff","Merchant pickup","A shop owner hands a packed order to a courier"],
 ["t1","Order preparation","A merchant carefully packs a customer order"],
 ["t2","On the route","A courier collects a parcel beside a delivery van"],
 ["t0","At the doorstep","A recipient accepts a parcel at her door"]
];
export default function Gallery(){
 const [index,select]=useState(0);
 const [play,set]=useState(false);
 const [hover,over]=useState(false);
 useEffect(()=>{const mq=matchMedia("(prefers-reduced-motion: reduce)");const update=()=>set(!mq.matches);update();mq.addEventListener("change",update);return()=>mq.removeEventListener("change",update)},[]);
 useEffect(()=>{if(!play||hover)return;const id=setInterval(()=>select(i=>(i+1)%slides.length),6500);return()=>clearInterval(id)},[play,hover]);
 function step(delta:number){set(false);select(i=>(i+delta+slides.length)%slides.length)}
 return <section className="zg" aria-label="Delivery in San Antonio" aria-roledescription="carousel" onMouseEnter={()=>over(true)} onMouseLeave={()=>over(false)} onFocus={e=>{if(!e.currentTarget.contains(e.relatedTarget))set(false)}}>
 {slides.map(([id,,desc],i)=><div key={id} role="img" aria-hidden={index!==i} aria-label={desc} className={"zpic "+id}/>)}
 <div className="zcaption"><span aria-live={play?"off":"polite"}><b>0{index+1} / 04</b>{slides[index]?.[1]}</span>
 <button aria-label={play?"Pause carousel":"Play carousel"} onMouseDown={e=>e.preventDefault()} onClick={()=>set(!play)}>{play?"Ⅱ":"▷"}</button>
 <button aria-label="Previous slide" onClick={()=>step(-1)}>←</button><button aria-label="Next slide" onClick={()=>step(1)}>→</button></div>
 </section>
}
