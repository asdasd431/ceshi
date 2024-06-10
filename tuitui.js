var body = $response.body;
var url = $request.url;
var obj= JSON.parse(body);

const vip ='/mine';

if(url.indexOf(vip)!=-1){
  obj.data.vip.end = "2999-01-01 00:00:00";
  obj.data.vip.status= 1;
  obj.data.points.perpetual= 99;
    body =JSON.stringify(obj);
}

$done({body});




