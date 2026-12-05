# Quốc Vượng PC – Phần mềm quản lý cửa hàng (Desktop LAN)

Máy chủ API (Express + Socket.IO + MySQL) của phần mềm. Giao diện nằm ở repo [fontend_app](https://github.com/mtqv82/fontend_app).

## Cấu trúc thư mục

```text
QuocVuongPC_Desktop_LAN/
├── backend/          repo này (backend_app): máy chủ API, cổng 3456
├── src/              repo fontend_app: giao diện (index.html, mobile.html)
├── main.js           cửa sổ Electron, mở src/index.html
├── package.json      thư viện npm, lệnh chạy và đóng gói .exe
├── lan-config.json   cấu hình MySQL, cổng, mã kết nối (KHÔNG đưa lên git)
├── backups/          bản sao lưu database (script đồng bộ tự tạo)
└── uploads/          ảnh phiếu bảo hành
```

`main.js`, `package.json`, `lan-config.json` nằm ở thư mục gốc, không thuộc repo nào. Máy mới thì tạo theo các bước dưới.

## Cần cài trước

- Node.js bản LTS (máy đang chạy: Node 24.11.1, npm 11.6.2)
- XAMPP để có MySQL / MariaDB (cổng 3306). Script đồng bộ database tự tìm `mysqldump` trong `C:\xampp\mysql\bin` để sao lưu.
- Git

## 1. Lấy code

```bash
mkdir QuocVuongPC_Desktop_LAN
cd QuocVuongPC_Desktop_LAN
git clone https://github.com/mtqv82/backend_app.git backend
git clone https://github.com/mtqv82/fontend_app.git src
```

## 2. Cài thư viện

Chạy ở thư mục gốc `QuocVuongPC_Desktop_LAN`. Các lệnh dùng được trong CMD, PowerShell và Git Bash.

Đã có `package.json` (chép nguyên thư mục từ máy cũ):

```bash
npm install
```

Máy mới, chưa có `package.json`:

```bash
# Tạo package.json
npm init -y
npm pkg set name=quocvuong-pc-manager main=main.js
npm pkg delete scripts.test

# Thư viện máy chủ
npm install express@4 cors@2 multer@2 mysql2@3 socket.io@4 @anthropic-ai/sdk@1 openai@7

# Electron (cửa sổ phần mềm) và electron-builder (đóng gói .exe)
npm install -D electron@45 electron-builder@24

# Lệnh chạy: npm start, npm run server, npm run build-exe
npm pkg set scripts.start="electron ." scripts.server="node backend/server.js" scripts.build-exe="electron-builder --win --x64"

# Cấu hình đóng gói .exe
npm pkg set build.appId=com.quocvuongpc.manager build.productName=QuocVuongPC_Manager build.directories.output=dist_exe
npm pkg set "build.files[0]=main.js" "build.files[1]=lan-config.json" "build.files[2]=backend/**/*" "build.files[3]=src/**/*"
npm pkg set "build.win.target[0]=nsis" "build.win.target[1]=portable"
```

Giữ nguyên số phiên bản (`@4`, `@45`...). Ví dụ `npm install express` không có `@4` sẽ cài Express 5, còn code hiện tại viết cho Express 4.

| Thư viện | Bản | Dùng cho |
| --- | --- | --- |
| express | 4.x | API máy chủ |
| cors | 2.x | cho máy khác trong mạng gọi API |
| multer | 2.x | tải ảnh lên phiếu bảo hành |
| mysql2 | 3.x | kết nối MySQL |
| socket.io | 4.x | cập nhật ngay giữa các máy |
| electron (dev) | 45.x | cửa sổ phần mềm |
| electron-builder (dev) | 24.x | đóng gói file .exe |

Thư viện giao diện có sẵn trong `src/vendor`, không cần cài: Chart.js 4.6.2, SheetJS xlsx 0.20.3, html5-qrcode, Font Awesome 6.4.0, Tailwind CSS (bản build sẵn).

## 3. Tạo main.js (máy mới)

Tạo `main.js` ở thư mục gốc:

```js
const { app, BrowserWindow, Menu } = require('electron');
const path = require('path');
const { startBackendServer } = require('./backend/server');

let mainWindow;

function createWindow() {
  // Khởi chạy Backend kết nối thẳng tới MySQL mạng LAN
  //startBackendServer();

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 860,
    minWidth: 1100,
    minHeight: 700,
    title: 'Phần mềm Quản lý Nội bộ - Máy tính Quốc Vượng (LAN Edition)',
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });

  Menu.setApplicationMenu(null);

  // Load giao diện Desktop
  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));
}

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
```

`main.js` không tự bật máy chủ (dòng `startBackendServer()` đang tắt). Máy chủ chạy riêng bằng `npm run server`.

## 4. lan-config.json

Không cần tạo tay. Chưa có file thì máy chủ dùng mặc định: MySQL `127.0.0.1:3306`, user `root`, không mật khẩu, database `quocvuong_pc`, cổng API `3456`. Lần chạy máy chủ đầu tiên tự ghi file, kèm mã kết nối PC và PIN điện thoại. Cần đổi thì sửa file:

```json
{
  "mysql": { "host": "127.0.0.1", "port": 3306, "user": "root", "password": "", "database": "quocvuong_pc" },
  "server": { "api_port": 3456 },
  "auth": { "pc_key": "(tự sinh)", "mobile_pin": "(tự sinh)" }
}
```

File có mật khẩu MySQL và mã kết nối nên không đưa lên git.

## 5. Tạo database

Bật MySQL trong XAMPP Control Panel, rồi chạy ở thư mục gốc:

```bash
node backend/migrations/dong_bo_cau_truc.js           # xem trước, không đổi gì
node backend/migrations/dong_bo_cau_truc.js --apply   # tạo database quocvuong_pc và đủ các bảng
```

Script so database với code: thiếu thì thêm, thừa thì xóa, và sao lưu vào `backups/` trước khi sửa database đang có. Chạy lại bao nhiêu lần cũng được. Bước này thay cho việc import file `database/quocvuong_pc.sql` cũ.

Khi code thêm bảng hoặc cột mới, phải khai báo vào `SCHEMA` trong `migrations/dong_bo_cau_truc.js`. Nếu không, script coi bảng / cột đó là thừa và xóa.

## 6. Chạy

Trên máy chủ (máy có MySQL):

```bash
npm run server   # máy chủ API, cổng 3456 (để cửa sổ này mở)
npm start        # mở phần mềm
```

- `npm run server` tự đồng bộ cấu trúc database trước khi mở cổng (chỉ khi MySQL ở chính máy này). Bỏ qua bước này: `node backend/server.js --khong-dong-bo`.
- Máy khác trong mạng: mở phần mềm, vào Cài đặt > Kết nối máy chủ, nhập `IP máy chủ:3456` và Mã kết nối PC. Mã kết nối PC và PIN điện thoại hiện ở trang Cài đặt trên máy chủ. Chưa nhập thì phần mềm dùng `DEFAULT_SERVER_URL` trong `src/js/api/config.js`.
- Điện thoại: mở `http://IP-máy-chủ:3456`, đăng nhập bằng PIN.
- Trang quản lý trên trình duyệt chỉ mở được ngay trên máy chủ: `http://127.0.0.1:3456/index.html`.

## 7. Đóng gói .exe

```bash
npm run build-exe   # bộ cài (nsis) và bản chạy ngay (portable) trong dist_exe/
```
