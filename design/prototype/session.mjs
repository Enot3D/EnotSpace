// Synthetic requests live in this tab and disappear on reload.
const requests = [];
export const demoRequests = () => requests.slice();
export function addDemoRequest(request) {
  const entry = {...request,id:String(1048+requests.length),status:'Новая'};
  requests.unshift(entry);
  return entry;
}
