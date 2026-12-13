const COURSE = '_1_1';
const CONTENT = '_2_1';
const NEW_ATTEMPT = '_4_1';
const DUE = '2099年1月1日 下午11:59';
const VIEW = `/webapps/assignment/uploadAssignment?course_id=${COURSE}&content_id=${CONTENT}&mode=view&group_id=`;
const NEW_ATTEMPT_URL = `/webapps/assignment/uploadAssignment?action=newAttempt&course_id=${COURSE}&content_id=${CONTENT}`;
const POST_URL = '/webapps/assignment/uploadAssignment?action=submit';
const absolute = (path) => new URL(path, 'https://www.bb.ustc.edu.cn').href;
const DOWNLOAD = `/webapps/assignment/download?course_id=${COURSE}&attempt_id=${NEW_ATTEMPT}&file_id=_5_1`;

function coursePortal() {
  return `<html><body><a href="/webapps/blackboard/execute/launcher?type=Course&id=${COURSE}">合成课程</a></body></html>`;
}

function courseLauncher() {
  return `<html><body><ul id="courseMenuPalette_contents">
    <li><a href="/webapps/blackboard/content/listContent.jsp?course_id=${COURSE}&amp;content_id=_9_1">课程内容</a></li>
  </ul></body></html>`;
}

function assignmentPage(due = DUE, ids = [CONTENT]) {
  return `<html><body><ul>${ids.map(id => `<li><h3>
    <a href="${VIEW.replace(CONTENT, id).replaceAll('&', '&amp;')}">合成作业</a></h3>
    <div>提交一个合成文件。截止日期 ${due}。</div></li>`).join('')}</ul></body></html>`;
}

function formPage(due = DUE, contentId = CONTENT) {
  return `<html><body>
    <h1 id="pageTitleHeader">上载作业：合成作业</h1>
    <div id="contentPanel">截止日期 ${due} 满分 100
      <form id="uploadAssignmentFormId" action="${POST_URL}" method="post" enctype="multipart/form-data">
        <input name="course_id" value="${COURSE}" type="hidden">
        <input name="content_id" value="${contentId}" type="hidden">
        <input name="attempt_id" value="" type="hidden">
        <input name="remove_file_id" value="" type="hidden">
        <input name="dispatch" value="" type="hidden">
        <textarea id="studentSubmission.text" name="studentSubmission.text"></textarea>
        <textarea id="student_commentstext" name="student_commentstext"></textarea>
        <input id="newFile_chooseLocalFile" type="file" multiple>
        <input name="bottom_提交" value="提交" type="submit">
      </form>
    </div></body></html>`;
}

function historyPage(due = DUE) {
  return `<html><body>
    <h1 id="pageTitleHeader">复查提交历史记录: 合成作业</h1>
    <div id="assignmentInfo"><h3>截止日期</h3><p>${due}</p></div>
    <h3 id="currentAttempt_label"><span class="mainLabel">尝试</span><span class="dateStamp">26-12-2 上午10:00</span></h3>
    <ul id="currentAttempt_submissionList"><li>
      <a class="attachment">synthetic.pdf</a>
      <a class="dwnldBtn" href="${DOWNLOAD.replaceAll('&', '&amp;')}"></a>
    </li></ul>
    <p id="bottom_submitButtonRow"><input value="开始新的" onclick="document.location='${NEW_ATTEMPT_URL.replaceAll('&', '&amp;')}';"></p>
  </body></html>`;
}

function response({ html = '', body = Buffer.alloc(0), type = 'text/html; charset=utf-8', status = 200 } = {}) {
  return {
    status: () => status,
    ok: () => status >= 200 && status < 300,
    headers: () => ({ 'content-type': type }),
    text: async () => html,
    body: async () => body
  };
}

export function createFake({ assignmentIds } = {}) {
  const sim = {
    history: false,
    formDue: DUE,
    posts: 0,
    pickerPlaceholder: null,
    files: null,
    comment: '',
    views: 0,
    downloads: 0,
  };
  const responsePromise = new Promise((resolve) => { sim.resolveResponse = resolve; });

  const page = () => {
    const listeners = new Map();
    const pageObject = {
      mainFrame: () => 'main-frame',
      on(event, callback) {
        listeners.set(event, callback);
      },
      off(event) {
        listeners.delete(event);
      },
      async route(_pattern, handler) {
        pageObject.handler = handler;
      },
      async goto(url) {
        sim.goto = url;
        const request = {
          url: () => absolute(url),
          method: () => 'GET',
          isNavigationRequest: () => true,
          frame: () => pageObject.mainFrame(),
          headers: () => ({})
        };
        await pageObject.handler(makeRoute(request, sim, null));
      },
      async waitForFunction() {},
      locator(selector) {
        if (selector === '#newFile_chooseLocalFile') {
          return {
            async setInputFiles(files) {
              sim.files = files;
            }
          };
        }
        if (selector.includes('bottom_提交')) {
          return {
            async click() {
              const form=new FormData();
              for(const [name,value] of Object.entries({
                course_id:COURSE,content_id:CONTENT,dispatch:'submit',attempt_id:'',remove_file_id:'',
                'studentSubmission.text':'',student_commentstext:sim.comment
              })) form.append(name,value);
              if (sim.pickerPlaceholder === 'empty') form.append('anythingButCurrentName', new Blob([]), 'blank-picker-placeholder');
              if (sim.pickerPlaceholder === 'unexpected') form.append('anythingButCurrentName', new Blob(['extra']), 'unexpected.zip');
              for(const [index,file] of sim.files.entries()) form.append(`newFile_LocalFile${index}`,new Blob([file.buffer],{type:'application/pdf'}),file.name);
              const post=new Response(form);
              let body=Buffer.from(await post.arrayBuffer());
              if (sim.pickerPlaceholder === 'empty') {
                body = Buffer.from(body.toString('latin1').replace('filename="blank-picker-placeholder"', 'filename=""'), 'latin1');
              }
              const request = {
                url: () => absolute(POST_URL),
                method: () => 'POST',
                isNavigationRequest: () => false,
                frame: () => 'main-frame',
                postDataBuffer: () => body,
                headers: () => Object.fromEntries(post.headers)
              };
              await pageObject.handler(makeRoute(request, sim, responsePromise));
            }
          };
        }
        throw new Error(`unexpected selector ${selector}`);
      },
      async evaluate(callback, argument) {
        const source = String(callback);
        if (source.includes('tinyMCE')) {
          sim.comment = argument;
          return undefined;
        }
        return undefined;
      },
      waitForResponse(predicate) {
        return new Promise((resolve) => {
          const original = sim.resolveResponse;
          sim.resolveResponse = (value) => {
            if (predicate(value)) {
              original(value);
              resolve(value);
            }
          };
        });
      },
      async close() {},
      _listeners: listeners
    };
    return pageObject;
  };

  const context = {
    request: {
      async get(url) {
        const parsed = new URL(url, 'https://www.bb.ustc.edu.cn');
        if (parsed.pathname === '/webapps/portal/execute/tabs/tabAction') {
          return response({ html: coursePortal() });
        }
        if (parsed.pathname === '/webapps/blackboard/execute/launcher') {
          return response({ html: courseLauncher() });
        }
        if (parsed.pathname === '/webapps/blackboard/content/listContent.jsp') {
          return response({ html: assignmentPage(undefined, assignmentIds) });
        }
        if (parsed.pathname === '/webapps/assignment/uploadAssignment') {
          sim.views += 1;
          if (parsed.searchParams.get('action') === 'newAttempt') {
            return response({ html: formPage(sim.formDue) });
          }
          if (sim.history) return response({ html: historyPage(sim.formDue) });
          return response({ html: formPage(sim.formDue, parsed.searchParams.get('content_id')) });
        }
        if (parsed.pathname === '/webapps/assignment/download') {
          sim.downloads += 1;
          return response({status:404});
        }
        return response({ status: 404, html: 'not found' });
      }
    },
    async newPage() {
      return page();
    }
  };

  return { sim, context, responsePromise };
}

function makeRoute(request, sim, responsePromise) {
  let handled = false;
  return {
    request: () => request,
    async fulfill({ body }) {
      handled = true;
      sim.fulfilled = body;
    },
    async continue() {
      handled = true;
      if (request.method() !== 'POST') return;
      sim.posts += 1;
      sim.history = true;
      const value = {
        url: () => absolute(POST_URL),
        status: () => sim.postStatus ?? 200,
        request: () => ({ method: () => 'POST' })
      };
      sim.resolveResponse?.(value);
    },
    async fallback() {
      return this.continue();
    },
    async abort() {
      handled = true;
      sim.aborted = true;
    },
    get handled() {
      return handled;
    }
  };
}

export { COURSE, CONTENT };
